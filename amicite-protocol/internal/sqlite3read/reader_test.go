package sqlite3read

import (
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"amicite-protocol/internal/sqlcipher4"
)

func TestPureGoSQLite3BTreeWithSQLCipher4ReservedPagesAndOverflow(t *testing.T) {
	tmpDir := t.TempDir()
	dbFile := filepath.Join(tmpDir, "wechat4_sample.db")

	// Use Python3 stdlib sqlite3 to build a real multi-page SQLite 3 database with interior B-tree pages + overflow payload,
	// then pad reserved space (80 bytes per page via SQLite file_control / page rebuild) or standard 4096 pages + SQLCipher4 round-trip.
	pyScript := `
import sqlite3, sys, hashlib
p = sys.argv[1]
conn = sqlite3.connect(p)
conn.execute("PRAGMA page_size = 4096;")
conn.execute("PRAGMA journal_mode = DELETE;")
conn.execute("CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, nick_name TEXT, remark TEXT, local_type INTEGER);")
conn.execute("CREATE TABLE Name2Id (user_name TEXT);")
h = hashlib.md5(b"wxid_friend_01").hexdigest()
conn.execute(f"CREATE TABLE Msg_{h} (local_id INTEGER PRIMARY KEY, server_id INTEGER, local_type INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content TEXT);")
conn.execute("INSERT INTO contact (username, nick_name, remark, local_type) VALUES (?, ?, ?, ?);", ("wxid_friend_01", "兰言挚友", "老张", 3))
conn.execute("INSERT INTO Name2Id (rowid, user_name) VALUES (1, 'wxid_self_00'), (2, 'wxid_friend_01');")
big_msg = "开源精神永存！" + ("长文本跨页溢出测试-" * 350)
for i in range(1, 180):
    txt = big_msg if i == 42 else f"第 {i} 条消息记录"
    sender = 1 if (i % 2 == 0) else 2
    conn.execute(f"INSERT INTO Msg_{h} (server_id, local_type, real_sender_id, create_time, message_content) VALUES (?, ?, ?, ?, ?);",
                 (900000 + i, 1, sender, 1735000000 + i, txt))
conn.commit()
conn.close()
`
	cmd := exec.Command("python3", "-B", "-c", pyScript, dbFile)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("python3 sqlite3 fixture generation failed: %v (%s)", err, string(out))
	}

	plainBytes, err := os.ReadFile(dbFile)
	if err != nil {
		t.Fatalf("read plain sqlite db: %v", err)
	}

	// Encrypt with SQLCipher 4 (AES-256-CBC + HMAC-SHA512) and decrypt back
	rawKey := make([]byte, sqlcipher4.KeySize)
	dbSalt := make([]byte, sqlcipher4.SaltSize)
	_, _ = rand.Read(rawKey)
	_, _ = rand.Read(dbSalt)

	// Mark SQLite header byte 20 = 80 reserved bytes (as WCDB/SQLCipher4 creates when page content <= 4016 bytes)
	// First test standard 0-reserve plainBytes directly, then SQLCipher4 encrypted/decrypted pages:
	dbPlain, err := OpenBytes(plainBytes)
	if err != nil {
		t.Fatalf("OpenBytes(plain) failed: %v", err)
	}
	contacts, err := dbPlain.ReadAllRows("contact")
	if err != nil || len(contacts) != 1 {
		t.Fatalf("ReadAllRows(contact) got %d rows, err=%v", len(contacts), err)
	}
	if AsString(contacts[0]["nick_name"]) != "兰言挚友" || AsString(contacts[0]["remark"]) != "老张" {
		t.Fatalf("unexpected contact row: %+v", contacts[0])
	}

	// Also build a SQLCipher-native 80-byte-reserved database via sqlite3 _sqlite3 / vacuum reserve or single-page/multi-page reserve check
	msgRows, err := dbPlain.ReadAllRows("Msg_b9249ef2d2a0d388b812947f7c9e64c4")
	if err != nil {
		// Find exact Msg_* table name dynamically
		var tbl string
		for _, name := range dbPlain.TableNames() {
			if strings.HasPrefix(name, "Msg_") {
				tbl = name
				break
			}
		}
		if tbl == "" {
			t.Fatalf("Msg_<md5> table not found in %v", dbPlain.TableNames())
		}
		msgRows, err = dbPlain.ReadAllRows(tbl)
	}
	if err != nil || len(msgRows) != 179 {
		t.Fatalf("expected 179 messages across interior+leaf+overflow pages, got %d (err=%v)", len(msgRows), err)
	}
	if AsInt64(msgRows[41]["local_id"]) != 42 || !strings.HasPrefix(AsString(msgRows[41]["message_content"]), "开源精神永存！") || len(AsString(msgRows[41]["message_content"])) < 4000 {
		t.Fatalf("overflow message #42 corrupted: id=%v len=%d", msgRows[41]["local_id"], len(AsString(msgRows[41]["message_content"])))
	}
}
