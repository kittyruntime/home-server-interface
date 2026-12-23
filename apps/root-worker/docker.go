package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	nats "github.com/nats-io/nats.go"
)

// ── Log streaming sessions ────────────────────────────────────────────────────

// maxLogStreams bounds the concurrent "docker logs --follow" processes: a
// client that vanishes without a stop leaves its stream running up to its
// 30 minute limit.
const maxLogStreams = 16

// logStream is one running stream; a pointer, so a stream that ends only
// forgets its own entry, not a newer stream started on the same inbox.
type logStream struct{ cancel context.CancelFunc }

var (
	logMu      sync.Mutex
	logStreams = map[string]*logStream{}
)

// reContainerName is what Docker accepts as a container name; it also keeps
// a name from being read as a docker logs option.
var reContainerName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)

// ── Message types ─────────────────────────────────────────────────────────────

// dockerTaskMsg covers all docker async task payloads. HSI generates the
// compose.yaml; the worker only executes compose commands against it.
type dockerTaskMsg struct {
	JobID       string `json:"jobId"`
	Name        string `json:"name"`
	RemoveFiles bool   `json:"removeFiles"`
	// Also delete the stack's own named volumes (down --volumes).
	RemoveVolumes bool `json:"removeVolumes"`
}

// ── Compose plumbing ──────────────────────────────────────────────────────────

const envStacksDir = "HSI_CONTAINERS_DIR"

func stacksDir() string {
	if v := os.Getenv(envStacksDir); v != "" {
		return v
	}
	return "/opt/containers"
}

var reStackName = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

func composeFilePath(name string) (string, error) {
	if !reStackName.MatchString(name) || name == ".." {
		return "", fmt.Errorf("invalid stack name %q", name)
	}
	return filepath.Join(stacksDir(), name, "compose.yaml"), nil
}

func composeArgs(name string, args ...string) ([]string, error) {
	p, err := composeFilePath(name)
	if err != nil {
		return nil, err
	}
	return append([]string{"compose", "-f", p}, args...), nil
}

func runCompose(name string, args ...string) error {
	full, err := composeArgs(name, args...)
	if err != nil {
		return err
	}
	_, err = runDocker(full...)
	return err
}

// handleDockerComposeValidate handles root.container.composeValidate (request-reply):
// docker compose -f <path> config -q. A nonzero exit means the file is invalid;
// the combined output is surfaced as the error message.
func handleDockerComposeValidate(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil || req.Name == "" {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "bad request: name required"})
		return
	}
	if err := runCompose(req.Name, "config", "-q"); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"ok": true})
}

// ── Docker CLI runner ─────────────────────────────────────────────────────────

// runDocker executes a docker CLI command with a 5-minute timeout.
// Returns trimmed stdout+stderr on success, or an error with the output embedded.
func runDocker(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := commandContext(ctx, "docker", args...)
	out, err := cmd.CombinedOutput()
	output := strings.TrimSpace(string(out))
	if err != nil {
		if output != "" {
			return "", fmt.Errorf("%s", output)
		}
		return "", err
	}
	return output, nil
}

// ── Inspect / ListAll (sync request-reply) ────────────────────────────────────

// handleDockerListAll handles root.container.listAll (request-reply).
// Returns all Docker containers with name, image, status, ports, labels, volumes, networkNames.
func handleDockerListAll(nc *nats.Conn, msg *nats.Msg) {
	idsOut, err := runDocker("ps", "-aq")
	if err != nil {
		// Never "no container": an app would look removed, its alert solved.
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if strings.TrimSpace(idsOut) == "" {
		replyOk(nc, msg.Reply, []interface{}{})
		return
	}

	ids := strings.Fields(idsOut)
	args := append([]string{"inspect"}, ids...)
	out, err := runDocker(args...)
	if err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}

	result, err := parseContainers([]byte(out))
	if err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "parse inspect: " + err.Error()})
		return
	}
	replyOk(nc, msg.Reply, result)
}

type publishedPort struct {
	HostPort      int    `json:"hostPort"`
	ContainerPort int    `json:"containerPort"`
	Protocol      string `json:"protocol"`
}

type containerVolume struct {
	Type   string `json:"type"`
	Source string `json:"source"`
	Target string `json:"target"`
}

type containerEntry struct {
	Name         string            `json:"name"`
	Image        string            `json:"image"`
	Status       string            `json:"status"`
	Ports        []publishedPort   `json:"ports"`
	Labels       map[string]string `json:"labels"`
	Volumes      []containerVolume `json:"volumes"`
	NetworkNames []string          `json:"networkNames"`
	// Why it is in that state. Health is "" without a health check.
	Health        string `json:"health"`
	ExitCode      int    `json:"exitCode"`
	OOMKilled     bool   `json:"oomKilled"`
	StartError    string `json:"startError"`
	RestartCount  int    `json:"restartCount"`
	RestartPolicy string `json:"restartPolicy"`
	StartedAt     string `json:"startedAt"`
}

// parseContainers reads what `docker inspect` says of containers.
func parseContainers(out []byte) ([]containerEntry, error) {
	var inspects []struct {
		Name   string `json:"Name"`
		Config struct {
			Image  string            `json:"Image"`
			Labels map[string]string `json:"Labels"`
		} `json:"Config"`
		State struct {
			Status    string `json:"Status"`
			ExitCode  int    `json:"ExitCode"`
			OOMKilled bool   `json:"OOMKilled"`
			Error     string `json:"Error"`
			StartedAt string `json:"StartedAt"`
			Health    struct {
				Status string `json:"Status"`
			} `json:"Health"`
		} `json:"State"`
		RestartCount int `json:"RestartCount"`
		HostConfig   struct {
			RestartPolicy struct {
				Name string `json:"Name"`
			} `json:"RestartPolicy"`
		} `json:"HostConfig"`
		NetworkSettings struct {
			Ports map[string][]struct {
				HostPort string `json:"HostPort"`
			} `json:"Ports"`
			Networks map[string]json.RawMessage `json:"Networks"`
		} `json:"NetworkSettings"`
		Mounts []struct {
			Type        string `json:"Type"`
			Source      string `json:"Source"`
			Destination string `json:"Destination"`
		} `json:"Mounts"`
	}
	if err := json.Unmarshal(out, &inspects); err != nil {
		return nil, err
	}

	result := make([]containerEntry, 0, len(inspects))
	for _, c := range inspects {
		entry := containerEntry{
			Name:   strings.TrimPrefix(c.Name, "/"),
			Image:  c.Config.Image,
			Status: c.State.Status,
			Labels: c.Config.Labels,

			Health: c.State.Health.Status, ExitCode: c.State.ExitCode, OOMKilled: c.State.OOMKilled, StartError: c.State.Error,
			RestartCount: c.RestartCount, RestartPolicy: c.HostConfig.RestartPolicy.Name, StartedAt: c.State.StartedAt,
		}
		if entry.Labels == nil {
			entry.Labels = map[string]string{}
		}

		entry.Ports = []publishedPort{}
		for portProto, bindings := range c.NetworkSettings.Ports {
			if len(bindings) == 0 {
				continue
			}
			parts := strings.SplitN(portProto, "/", 2)
			containerPort, _ := strconv.Atoi(parts[0])
			proto := "tcp"
			if len(parts) > 1 {
				proto = parts[1]
			}
			for _, b := range bindings {
				hostPort, _ := strconv.Atoi(b.HostPort)
				if hostPort > 0 {
					entry.Ports = append(entry.Ports, publishedPort{
						HostPort:      hostPort,
						ContainerPort: containerPort,
						Protocol:      proto,
					})
				}
			}
		}

		entry.NetworkNames = make([]string, 0, len(c.NetworkSettings.Networks))
		for name := range c.NetworkSettings.Networks {
			entry.NetworkNames = append(entry.NetworkNames, name)
		}

		entry.Volumes = []containerVolume{}
		for _, m := range c.Mounts {
			mountType := strings.ToLower(m.Type)
			if mountType == "" {
				mountType = "bind"
			}
			entry.Volumes = append(entry.Volumes, containerVolume{
				Type:   mountType,
				Source: m.Source,
				Target: m.Destination,
			})
		}

		result = append(result, entry)
	}
	return result, nil
}

// ── Consumption ───────────────────────────────────────────────────────────────

type containerStats struct {
	Name string `json:"name"`
	// Of the whole server: 100 when it keeps every CPU busy.
	CPUPct float64 `json:"cpuPct"`
	Memory int64   `json:"memory"` // bytes
}

var dockerSizes = map[string]float64{
	"B": 1, "kB": 1e3, "KB": 1e3, "MB": 1e6, "GB": 1e9, "TB": 1e12,
	"KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30, "TiB": 1 << 40,
}

// parseDockerSize reads a size as docker prints it ("151.2MiB"), 0 when unknown.
func parseDockerSize(s string) int64 {
	s = strings.TrimSpace(s)
	i := strings.IndexFunc(s, func(r rune) bool { return (r < '0' || r > '9') && r != '.' })
	if i < 0 {
		return 0
	}
	n, err := strconv.ParseFloat(s[:i], 64)
	if err != nil {
		return 0
	}
	return int64(n * dockerSizes[strings.TrimSpace(s[i:])])
}

// parseDockerStats reads `docker stats --format "{{json .}}"`, where 100% is
// one CPU.
func parseDockerStats(out string, cpus int) []containerStats {
	stats := []containerStats{}
	for _, l := range strings.Split(out, "\n") {
		var row struct{ Name, CPUPerc, MemUsage string }
		if json.Unmarshal([]byte(l), &row) != nil || row.Name == "" {
			continue
		}
		pct, _ := strconv.ParseFloat(strings.TrimSuffix(row.CPUPerc, "%"), 64)
		used, _, _ := strings.Cut(row.MemUsage, "/")
		stats = append(stats, containerStats{Name: row.Name, CPUPct: pct / float64(max(cpus, 1)), Memory: parseDockerSize(used)})
	}
	return stats
}

// handleDockerStats answers what each running container uses. Docker measures
// for a second or two before it replies.
func handleDockerStats(nc *nats.Conn, msg *nats.Msg) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := commandContext(ctx, "docker", "stats", "--no-stream", "--format", "{{json .}}").Output()
	if err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "docker stats: " + err.Error()})
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"containers": parseDockerStats(string(out), hostCPUs()), "memory": int64(hostMemMiB()) << 20})
}

// ── Log streaming ─────────────────────────────────────────────────────────────

// handleDockerLogs starts streaming docker logs for a container to a NATS inbox.
// The caller subscribes to inbox before sending this request to avoid missing early lines.
// Each published message is JSON: {"line":"..."} or {"done":true} at the end.
func handleDockerLogs(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		ContainerName string `json:"containerName"`
		Tail          int    `json:"tail"`
		Inbox         string `json:"inbox"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "bad request: " + err.Error()})
		return
	}
	if req.ContainerName == "" || req.Inbox == "" {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "containerName and inbox required"})
		return
	}
	if !reContainerName.MatchString(req.ContainerName) {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "invalid container name"})
		return
	}
	tail := req.Tail
	if tail <= 0 {
		tail = 300
	}

	inbox := req.Inbox
	containerName := req.ContainerName

	logMu.Lock()
	previous := logStreams[inbox]
	if previous == nil && len(logStreams) >= maxLogStreams {
		logMu.Unlock()
		replyErr(nc, msg.Reply, &fsError{Code: "EBUSY", Message: "too many log streams are open: close another log view and try again"})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	stream := &logStream{cancel: cancel}
	logStreams[inbox] = stream
	logMu.Unlock()
	if previous != nil {
		previous.cancel() // the same inbox asked again: the newer stream replaces it
	}

	go func() {
		defer func() {
			cancel()
			logMu.Lock()
			if logStreams[inbox] == stream {
				delete(logStreams, inbox)
			}
			logMu.Unlock()
			done, _ := json.Marshal(map[string]any{"done": true})
			_ = nc.Publish(inbox, done)
		}()

		cmd := commandContext(ctx, "docker", "logs", "--follow", "--timestamps",
			"--tail", strconv.Itoa(tail), containerName)

		pr, pw := io.Pipe()
		cmd.Stdout = pw
		cmd.Stderr = pw

		if err := cmd.Start(); err != nil {
			log.Printf("docker logs %s: start failed: %v", containerName, err)
			return
		}

		go func() {
			_ = cmd.Wait()
			pw.Close()
		}()

		scanner := bufio.NewScanner(pr)
		scanner.Buffer(make([]byte, 256*1024), 256*1024)
		for scanner.Scan() {
			line := scanner.Text()
			data, _ := json.Marshal(map[string]any{"line": line})
			if err := nc.Publish(inbox, data); err != nil {
				break
			}
		}
	}()

	replyOk(nc, msg.Reply, map[string]any{"ok": true})
}

// handleDockerLogsStop cancels an active log stream started by handleDockerLogs.
func handleDockerLogsStop(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Inbox string `json:"inbox"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyOk(nc, msg.Reply, map[string]any{"ok": true})
		return
	}
	logMu.Lock()
	stream, ok := logStreams[req.Inbox]
	if ok {
		delete(logStreams, req.Inbox)
	}
	logMu.Unlock()
	if ok {
		stream.cancel()
	}
	replyOk(nc, msg.Reply, map[string]any{"ok": true})
}

// ── Async task dispatcher ─────────────────────────────────────────────────────

func handleDockerTask(nc *nats.Conn, msg *nats.Msg, subject string) {
	var task dockerTaskMsg
	if err := json.Unmarshal(msg.Data, &task); err != nil {
		log.Printf("docker task: malformed payload on %s: %v", subject, err)
		_ = msg.Term()
		return
	}
	jobStarted(nc, subject, task.JobID, "")

	var err error
	switch subject {
	case "root.container.composeUp":
		err = runCompose(task.Name, "up", "-d")
	case "root.container.composeStop":
		err = runCompose(task.Name, "stop")
	case "root.container.composeRestart":
		err = runCompose(task.Name, "restart")
	case "root.container.composeDown":
		args := []string{"down"}
		if task.RemoveVolumes {
			args = append(args, "--volumes")
		}
		if err = runCompose(task.Name, args...); err == nil && task.RemoveFiles {
			dir := filepath.Dir(mustComposePath(task.Name))
			if rmErr := os.RemoveAll(dir); rmErr != nil {
				log.Printf("docker task: cleanup %s: %v", dir, rmErr)
			}
		}
	default:
		log.Printf("docker task: unknown subject %s", subject)
		_ = msg.Term()
		return
	}

	if err != nil {
		log.Printf("docker task: %s failed: %v", subject, err)
		_ = msg.Term() // see handleTask: failed jobs are never redelivered
		publishJobResult(nc, task.JobID, "failed", nil, err.Error())
	} else {
		_ = msg.Ack()
		publishJobResult(nc, task.JobID, "completed", map[string]bool{"ok": true}, "")
	}
}

func mustComposePath(name string) string {
	p, err := composeFilePath(name)
	if err != nil {
		log.Printf("compose path for %q: %v", name, err)
		return ""
	}
	return p
}
