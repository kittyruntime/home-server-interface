package main

// Tests never reach a running worker: results are announced to nobody unless a test
// records them (recordPublishes).
func init() { publishUpdateResult = func(lastResult) {} }
