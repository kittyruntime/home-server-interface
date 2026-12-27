package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The channel between the backend and this worker: request handlers, events
// and the job queue meet here; socket.go serves it on a Unix socket.
//
// A handler gets a busMsg and answers by publishing to msg.Reply. Any other
// subject is an event, sent to whoever listens on GET /events.

type busMsg struct {
	Subject string
	Reply   string
	Data    []byte
	Header  http.Header
	settle  func() // a job only: removes it from the queue
}

// Ack and Term both end a job: it is never run again.
func (m *busMsg) Ack() error  { return m.end() }
func (m *busMsg) Term() error { return m.end() }

func (m *busMsg) end() error {
	if m.settle != nil {
		m.settle()
	}
	return nil
}

type busHandler func(nc *busConn, msg *busMsg)

type busConn struct {
	handlers map[string]chan *busMsg
	replies  sync.Map // reply subject -> chan *busMsg
	nextID   atomic.Uint64
	writing  atomic.Int64 // answers published and not yet on the wire
	hub      eventHub
}

const replyPrefix = "_REPLY."

// maxWaitingRequests bounds the requests waiting behind a slow one of the same
// subject; past it, callers wait to be let in.
const maxWaitingRequests = 1024

var errNoBus = errors.New("no channel to the backend")

func newBus() *busConn { return &busConn{handlers: map[string]chan *busMsg{}} }

// handle serves subject one request at a time, in order: handlers rely on not
// running twice at once. One that takes long answers from its own goroutine.
func (c *busConn) handle(subject string, h busHandler) {
	queue := make(chan *busMsg, maxWaitingRequests)
	c.handlers[subject] = queue
	go func() {
		for msg := range queue {
			serveSync(c, subject, h, msg)
		}
	}()
}

func (c *busConn) Publish(subject string, data []byte) error {
	return c.PublishMsg(&busMsg{Subject: subject, Data: data})
}

func (c *busConn) PublishMsg(msg *busMsg) error {
	if c == nil {
		return errNoBus
	}
	if !strings.HasPrefix(msg.Subject, replyPrefix) {
		return c.hub.publish(msg.Subject, msg.Data)
	}
	// Whoever takes the channel out of the map is the only one to use it: a
	// second answer, or one after the caller left, goes nowhere.
	if ch, ok := c.replies.LoadAndDelete(msg.Subject); ok {
		c.writing.Add(1)
		ch.(chan *busMsg) <- msg
	}
	return nil
}

// Flush waits (2 s at most) until the answers published are written.
func (c *busConn) Flush() error {
	if c == nil {
		return errNoBus
	}
	for deadline := time.Now().Add(2 * time.Second); c.writing.Load() > 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			return errors.New("an answer is still being written")
		}
	}
	return nil
}

// ── Events ────────────────────────────────────────────────────────────────────

// busEvent is one line of GET /events. Replay marks the end of a job sent
// again to a backend that has just connected, which may have missed it.
type busEvent struct {
	Subject string          `json:"subject"`
	Data    json.RawMessage `json:"data"`
	Replay  bool            `json:"replay,omitempty"`
}

const (
	subscriberBuffer = 4096
	// The ends of jobs kept for a backend that was away when they happened.
	rememberedEnds = 500
	// How long a log stream waits for a reader that does not keep up.
	slowReader = 10 * time.Second
)

type subscriber struct {
	subject string // one stream (container logs); empty: every "events." subject
	ch      chan busEvent
	gone    chan struct{}
	once    sync.Once
}

func (s *subscriber) drop() { s.once.Do(func() { close(s.gone) }) }

type eventHub struct {
	mu   sync.Mutex
	subs map[*subscriber]struct{}
	ends []busEvent
}

// subscribe listens to one subject, or to every event when it is empty; those
// first get the last job ends again.
func (h *eventHub) subscribe(subject string) *subscriber {
	s := &subscriber{subject: subject, ch: make(chan busEvent, subscriberBuffer), gone: make(chan struct{})}
	h.mu.Lock()
	defer h.mu.Unlock()
	if subject == "" {
		for _, e := range h.ends {
			s.ch <- e // fewer than the buffer holds
		}
	}
	if h.subs == nil {
		h.subs = map[*subscriber]struct{}{}
	}
	h.subs[s] = struct{}{}
	return s
}

func (h *eventHub) unsubscribe(s *subscriber) {
	h.mu.Lock()
	delete(h.subs, s)
	h.mu.Unlock()
	s.drop()
}

func (h *eventHub) publish(subject string, data []byte) error {
	e := busEvent{Subject: subject, Data: data}
	if !strings.HasPrefix(subject, "events.") {
		return h.publishStream(e)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if isJobEnd(subject, data) {
		end := e
		end.Replay = true
		h.ends = append(h.ends, end)
		if len(h.ends) > rememberedEnds {
			h.ends = append([]busEvent(nil), h.ends[len(h.ends)-rememberedEnds:]...)
		}
	}
	for s := range h.subs {
		if s.subject != "" {
			continue
		}
		select {
		case s.ch <- e:
		default:
			// Never hold the worker back: this backend connects again and gets
			// the ends of jobs it missed.
			delete(h.subs, s)
			s.drop()
		}
	}
	return nil
}

// publishStream sends to the one reader of a stream, at the reader's pace.
func (h *eventHub) publishStream(e busEvent) error {
	h.mu.Lock()
	var to *subscriber
	for s := range h.subs {
		if s.subject == e.Subject {
			to = s
			break
		}
	}
	h.mu.Unlock()
	if to == nil {
		return fmt.Errorf("nobody reads %s", e.Subject)
	}
	t := time.NewTimer(slowReader)
	defer t.Stop()
	select {
	case to.ch <- e:
		return nil
	case <-to.gone:
		return fmt.Errorf("the reader of %s left", e.Subject)
	case <-t.C:
		h.unsubscribe(to)
		return fmt.Errorf("the reader of %s does not keep up", e.Subject)
	}
}

func isJobEnd(subject string, data []byte) bool {
	if !strings.HasPrefix(subject, "events.job.") {
		return false
	}
	var e struct {
		Status string `json:"status"`
	}
	return json.Unmarshal(data, &e) == nil && (e.Status == "completed" || e.Status == "failed")
}
