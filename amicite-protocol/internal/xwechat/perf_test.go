package xwechat

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestListAccountMessageShardsUnion(t *testing.T) {
	dir := t.TempDir()
	h := NewHost(HostConfig{DataDir: dir})
	defer h.Close()

	wxid := "wxid_synthetic_user_002"
	activeStorage := filepath.Join(dir, "slots", "slot_1", "xwechat_files", wxid, "db_storage")
	decStorage := filepath.Join(dir, "decrypted", wxid)

	for _, p := range []string{
		filepath.Join(activeStorage, "message", "message_0.db"),
		filepath.Join(activeStorage, "message", "message_fts.db"),
		filepath.Join(decStorage, "message", "message_0.db"),
		filepath.Join(decStorage, "message", "message_1.db"),
		filepath.Join(decStorage, "message", "message_2.db"),
	} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("stub"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	got := h.listAccountMessageShards(wxid, activeStorage)
	want := []string{"message/message_0.db", "message/message_1.db", "message/message_2.db"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestEvictIdleDBCacheAndCloseIdempotent(t *testing.T) {
	dir := t.TempDir()
	h := NewHost(HostConfig{DataDir: dir})

	now := time.Now()
	h.cacheMu.Lock()
	h.dbCache["stale.db"] = cachedSQLiteEntry{lastUsed: now.Add(-5 * time.Minute)}
	h.dbCache["fresh.db"] = cachedSQLiteEntry{lastUsed: now.Add(-30 * time.Second)}
	h.cacheMu.Unlock()

	evicted := h.evictIdleDBCache(now, 3*time.Minute)
	if evicted != 1 {
		t.Fatalf("expected 1 evicted entry, got %d", evicted)
	}
	h.cacheMu.Lock()
	_, hasStale := h.dbCache["stale.db"]
	_, hasFresh := h.dbCache["fresh.db"]
	h.cacheMu.Unlock()
	if hasStale || !hasFresh {
		t.Fatalf("unexpected cache state: hasStale=%v hasFresh=%v", hasStale, hasFresh)
	}

	// Close must be safe to call multiple times
	h.Close()
	h.Close()
}
