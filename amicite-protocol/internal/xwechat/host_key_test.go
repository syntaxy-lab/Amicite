package xwechat

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSaveCachedKeysPreservesImgKeysAndHistory(t *testing.T) {
	dir := t.TempDir()
	h := NewHost(HostConfig{DataDir: dir})
	defer h.Close()

	wxid := "wxid_synthetic_user_001"
	keyPath := filepath.Join(dir, "keys", wxid+".json")

	seed := persistedKeysDoc{
		Wxid:              wxid,
		PassphraseHex:     "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		ImgAESKeyHex:      "30313233343536373839616263646566",
		ImgXorKey:         0x9d,
		PassphraseHistory: []string{"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
		DBKeys:            map[string]string{"contact/contact.db": "1111"},
	}
	raw, err := json.Marshal(seed)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	h.saveCachedKeys(
		wxid,
		"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		"2222",
		map[string]string{"message/message_0.db": "3333"},
	)

	aesKey, xorKey := h.loadCachedImgKeys(wxid)
	if !bytes.Equal(aesKey, []byte("0123456789abcdef")) || xorKey != 0x9d {
		t.Fatalf("image keys not preserved: aes=%x xor=0x%x", aesKey, xorKey)
	}

	afterRaw, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	var got persistedKeysDoc
	if err := json.Unmarshal(afterRaw, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.PassphraseHistory) != 2 {
		t.Fatalf("expected 2 passphrase history entries, got %v", got.PassphraseHistory)
	}
	if got.DBKeys["contact/contact.db"] != "1111" || got.DBKeys["message/message_0.db"] != "3333" {
		t.Fatalf("expected merged db_keys, got %v", got.DBKeys)
	}
}
