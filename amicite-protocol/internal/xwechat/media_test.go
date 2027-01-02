package xwechat

import (
	"bytes"
	"crypto/aes"
	"encoding/binary"
	"testing"

	"github.com/klauspost/compress/zstd"
)

func TestDecodeMessageContentZstd(t *testing.T) {
	enc, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatalf("zstd writer: %v", err)
	}
	defer enc.Close()

	xml := `<msg><img md5="0123456789abcdef0123456789abcdef" length="12345" /></msg>`
	comp := enc.EncodeAll([]byte(xml), nil)
	if got := decodeMessageContent(comp); got != xml {
		t.Fatalf("got %q, want %q", got, xml)
	}
	if got := decodeMessageContent("plain text"); got != "plain text" {
		t.Fatalf("plain got %q", got)
	}
}

func TestDecodeWeChatDatV2(t *testing.T) {
	key := []byte("0123456789abcdef")
	xorKey := byte(0x9d)

	plain := make([]byte, 1024+100+50)
	plain[0], plain[1], plain[2], plain[3] = 0xFF, 0xD8, 0xFF, 0xE0
	for i := 4; i < len(plain)-2; i++ {
		plain[i] = byte(i * 31)
	}
	plain[len(plain)-2], plain[len(plain)-1] = 0xFF, 0xD9

	aesIn := make([]byte, 1040)
	copy(aesIn[:1024], plain[:1024])
	for i := 1024; i < 1040; i++ {
		aesIn[i] = 16
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	aesOut := make([]byte, 1040)
	for off := 0; off < 1040; off += 16 {
		block.Encrypt(aesOut[off:off+16], aesIn[off:off+16])
	}

	var dat bytes.Buffer
	dat.Write(v2DatMagic)
	_ = binary.Write(&dat, binary.LittleEndian, uint32(1024))
	_ = binary.Write(&dat, binary.LittleEndian, uint32(50))
	dat.WriteByte(0x01)
	dat.Write(aesOut)
	dat.Write(plain[1024 : 1024+100])
	for _, b := range plain[1024+100:] {
		dat.WriteByte(b ^ xorKey)
	}

	got, mime, err := DecodeWeChatDat(dat.Bytes(), key, xorKey)
	if err != nil {
		t.Fatalf("DecodeWeChatDat error: %v", err)
	}
	if mime != "image/jpeg" {
		t.Fatalf("mime=%q, want image/jpeg", mime)
	}
	if !bytes.Equal(got, plain) {
		t.Fatalf("decrypted bytes mismatch: got len %d want %d", len(got), len(plain))
	}
}

func TestExtractHEVCFromWXGF(t *testing.T) {
	payload := append([]byte("wxgf\x00\x00\x00\x00header"), []byte{0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c}...)
	hevc := extractHEVCFromWXGF(payload)
	if len(hevc) != 7 || hevc[4] != 0x40 {
		t.Fatalf("unexpected extracted HEVC slice: %x", hevc)
	}
}
