package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func TestEnsurePrivateDBEnforces0600(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "session.db")

	if err := ensurePrivateDB(dbPath); err != nil {
		t.Fatalf("ensurePrivateDB create failed: %v", err)
	}
	st, err := os.Stat(dbPath)
	if err != nil {
		t.Fatalf("stat created db: %v", err)
	}
	if got := st.Mode().Perm(); got != 0o600 {
		t.Fatalf("expected 0600 on created db, got %04o", got)
	}

	// Pre-existing looser permissions on db and WAL/SHM companions are tightened to 0600.
	if err := os.Chmod(dbPath, 0o644); err != nil {
		t.Fatalf("chmod db: %v", err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.WriteFile(dbPath+suffix, []byte("x"), 0o644); err != nil {
			t.Fatalf("write companion %s: %v", suffix, err)
		}
		if err := os.Chmod(dbPath+suffix, 0o644); err != nil {
			t.Fatalf("chmod companion %s: %v", suffix, err)
		}
	}

	if err := ensurePrivateDB(dbPath); err != nil {
		t.Fatalf("ensurePrivateDB tighten failed: %v", err)
	}
	for _, p := range []string{dbPath, dbPath + "-wal", dbPath + "-shm"} {
		st, err := os.Stat(p)
		if err != nil {
			t.Fatalf("stat %s: %v", p, err)
		}
		if got := st.Mode().Perm(); got != 0o600 {
			t.Fatalf("expected 0600 on %s, got %04o", p, got)
		}
	}
}

// minimalPNGHeader builds a PNG signature + IHDR chunk declaring (w, h) with no pixel payload.
// image.DecodeConfig parses it cheaply; full image.Decode would fail or allocate huge memory.
func minimalPNGHeader(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], w)
	binary.BigEndian.PutUint32(ihdr[4:8], h)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // RGB
	_ = binary.Write(&buf, binary.BigEndian, uint32(len(ihdr)))
	buf.WriteString("IHDR")
	buf.Write(ihdr)
	crc := crc32.ChecksumIEEE(append([]byte("IHDR"), ihdr...))
	_ = binary.Write(&buf, binary.BigEndian, crc)
	return buf.Bytes()
}

func TestImageDimensionsAndThumbnailDecodeConfig(t *testing.T) {
	// Normal PNG: returns exact dimensions and a valid JPEG thumbnail.
	img := image.NewRGBA(image.Rect(0, 0, 120, 80))
	for y := 0; y < 80; y++ {
		for x := 0; x < 120; x++ {
			img.Set(x, y, color.RGBA{R: 100, G: 150, B: 200, A: 255})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	w, h, err := imageDimensions(pngBuf.Bytes())
	if err != nil || w != 120 || h != 80 {
		t.Fatalf("imageDimensions = (%d, %d, %v), want (120, 80, nil)", w, h, err)
	}
	thumb, tw, th, err := thumbnail(pngBuf.Bytes())
	if err != nil {
		t.Fatalf("thumbnail failed: %v", err)
	}
	if tw != 120 || th != 80 || len(thumb) == 0 {
		t.Fatalf("unexpected thumbnail result: w=%d h=%d bytes=%d", tw, th, len(thumb))
	}

	// Oversized header-only PNG (10000x10000 > maxThumbnailPixels):
	// DecodeConfig returns dimensions without invoking full pixel Decode.
	hugeHeader := minimalPNGHeader(10000, 10000)
	thumb, w, h, err = thumbnail(hugeHeader)
	if err != nil {
		t.Fatalf("oversized header thumbnail returned error: %v", err)
	}
	if thumb != nil || w != 10000 || h != 10000 {
		t.Fatalf("expected (nil, 10000, 10000), got (%d bytes, %d, %d)", len(thumb), w, h)
	}
}

func TestWorkPoolBoundsConcurrencyAndDrains(t *testing.T) {
	const maxWorkers = 3
	pool := newWorkPool(maxWorkers, 16)

	var active atomic.Int32
	var peak atomic.Int32
	var completed atomic.Int32
	release := make(chan struct{})
	started := make(chan struct{}, maxWorkers)

	ctx := context.Background()
	for i := 0; i < 12; i++ {
		ok := pool.submit(ctx, func() {
			cur := active.Add(1)
			for {
				prev := peak.Load()
				if cur <= prev || peak.CompareAndSwap(prev, cur) {
					break
				}
			}
			select {
			case started <- struct{}{}:
			default:
			}
			<-release
			active.Add(-1)
			completed.Add(1)
		})
		if !ok {
			t.Fatalf("submit %d failed", i)
		}
	}

	// Wait until all 3 workers are busy, then release all jobs and verify clean drain.
	for i := 0; i < maxWorkers; i++ {
		<-started
	}
	close(release)
	pool.shutdown()

	if got := completed.Load(); got != 12 {
		t.Fatalf("completed = %d, want 12", got)
	}
	if got := peak.Load(); got > maxWorkers {
		t.Fatalf("peak concurrency = %d, exceeded maxWorkers %d", got, maxWorkers)
	}
	if got := active.Load(); got != 0 {
		t.Fatalf("active workers after shutdown = %d, want 0", got)
	}
}

func TestCommandDispatcherIsolatesInteractiveFromSaturatedMedia(t *testing.T) {
	// Verify op lane classification.
	for _, op := range []string{"download", "upload", "historyRequest", "pairPhone"} {
		if !isSlowOp(op) {
			t.Fatalf("expected %q to route to slow lane", op)
		}
	}
	for _, op := range []string{"send", "chatPresence", "markRead", "presence", "status", "group"} {
		if isSlowOp(op) {
			t.Fatalf("expected %q to route to fast interactive lane", op)
		}
	}

	const slowWorkers = 2
	const slowQueue = 2
	dispatcher := newCommandDispatcher(2, 4, slowWorkers, slowQueue)

	releaseSlow := make(chan struct{})
	slowStarted := make(chan struct{}, slowWorkers)
	var slowCompleted atomic.Int32

	// First occupy all slow workers and wait until each is actively blocked on releaseSlow,
	// guaranteeing the buffered channel is empty before we fill its queue slots.
	for i := 0; i < slowWorkers; i++ {
		if !dispatcher.submit("download", func() {
			slowStarted <- struct{}{}
			<-releaseSlow
			slowCompleted.Add(1)
		}) {
			t.Fatalf("slow worker submit %d unexpectedly rejected", i)
		}
	}
	for i := 0; i < slowWorkers; i++ {
		<-slowStarted
	}
	// Now fill every remaining slot in the slow lane's queue.
	for i := 0; i < slowQueue; i++ {
		if !dispatcher.submit("download", func() {
			<-releaseSlow
			slowCompleted.Add(1)
		}) {
			t.Fatalf("slow queue submit %d unexpectedly rejected", i)
		}
	}
	totalSlow := slowWorkers + slowQueue

	// An overflow slow command must fail fast without blocking the caller (stdin reader loop).
	if dispatcher.submit("download", func() {}) {
		t.Fatalf("expected overflow slow submit to return false without blocking")
	}

	// Interactive commands must execute and complete immediately while all slow workers stay blocked.
	interactiveOps := []string{"send", "chatPresence", "markRead"}
	interactiveDone := make(chan string, len(interactiveOps))
	for _, op := range interactiveOps {
		opName := op
		if !dispatcher.submit(opName, func() {
			interactiveDone <- opName
		}) {
			t.Fatalf("interactive op %q unexpectedly rejected", opName)
		}
	}
	for range interactiveOps {
		<-interactiveDone
	}

	// Slow jobs must still be blocked until released, then drain cleanly on shutdown.
	if got := slowCompleted.Load(); got != 0 {
		t.Fatalf("slow jobs completed early: %d", got)
	}
	close(releaseSlow)
	dispatcher.shutdown()
	if got := slowCompleted.Load(); got != int32(totalSlow) {
		t.Fatalf("slow completed = %d, want %d", got, totalSlow)
	}
}

func TestRunRejectsInvalidJSONForAllOps(t *testing.T) {
	b := &bridge{ctx: context.Background()}
	ops := []string{
		"pairPhone",
		"presence",
		"group",
		"lids",
		"isOnWhatsApp",
		"userInfo",
		"blocked",
		"avatar",
	}
	bad := json.RawMessage(`{"broken":`)
	for _, op := range ops {
		if _, err := b.run(op, bad); err == nil {
			t.Errorf("op %q silently accepted invalid JSON", op)
		}
	}
}
