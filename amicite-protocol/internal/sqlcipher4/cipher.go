package sqlcipher4

import (
	"bufio"
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

const (
	DefaultPageSize = 4096
	SaltSize        = 16
	KeySize         = 32 // AES-256
	IVSize          = 16
	HMACSize        = 64 // HMAC-SHA512
	ReserveSize     = IVSize + HMACSize // 80 bytes reserved at end of every page
	DefaultKDFIter  = 256000
	MACKDFIter      = 2
	MacSaltXorMask  = 0x3a

	WALHeaderSize      = 32
	WALFrameHeaderSize = 24
	WALMagicLE         = 0x377f0682
	WALMagicBE         = 0x377f0683
)

var (
	SQLiteHeaderMagic = []byte("SQLite format 3\x00")
	ErrInvalidDBSize  = errors.New("sqlcipher4: database smaller than 1 page (4096 bytes)")
	ErrInvalidKeySize = errors.New("sqlcipher4: raw key must be 32 bytes")
	ErrHMACMismatch   = errors.New("sqlcipher4: page HMAC-SHA512 verification failed")
	ErrKeyNotFound    = errors.New("sqlcipher4: matching SQLCipher 4 key not found in process memory")
	ErrInvalidWAL     = errors.New("sqlcipher4: invalid SQLite WAL header")
)

// PBKDF2SHA512 implements zero-allocation-loop RFC 2898 PBKDF2-HMAC-SHA512 using pure Go standard library,
// precomputing ipad/opad blocks and reusing two sha512.New() hashers across all 256,000 iterations.
func PBKDF2SHA512(password, salt []byte, iter, keyLen int) []byte {
	const blockSize = sha512.BlockSize // 128
	const hashLen = sha512.Size        // 64

	var keyBlock [blockSize]byte
	if len(password) > blockSize {
		sum := sha512.Sum512(password)
		copy(keyBlock[:], sum[:])
	} else {
		copy(keyBlock[:], password)
	}

	var ipad, opad [blockSize]byte
	for i := 0; i < blockSize; i++ {
		ipad[i] = keyBlock[i] ^ 0x36
		opad[i] = keyBlock[i] ^ 0x5c
	}

	hInner := sha512.New()
	hOuter := sha512.New()

	numBlocks := (keyLen + hashLen - 1) / hashLen
	out := make([]byte, 0, numBlocks*hashLen)
	var blockBuf [4]byte
	var u [hashLen]byte
	var t [hashLen]byte

	for block := 1; block <= numBlocks; block++ {
		binary.BigEndian.PutUint32(blockBuf[:], uint32(block))

		hInner.Reset()
		hInner.Write(ipad[:])
		hInner.Write(salt)
		hInner.Write(blockBuf[:])
		hInner.Sum(u[:0])

		hOuter.Reset()
		hOuter.Write(opad[:])
		hOuter.Write(u[:])
		hOuter.Sum(u[:0])

		copy(t[:], u[:])

		for i := 2; i <= iter; i++ {
			hInner.Reset()
			hInner.Write(ipad[:])
			hInner.Write(u[:])
			hInner.Sum(u[:0])

			hOuter.Reset()
			hOuter.Write(opad[:])
			hOuter.Write(u[:])
			hOuter.Sum(u[:0])

			for j := 0; j < hashLen; j++ {
				t[j] ^= u[j]
			}
		}
		out = append(out, t[:]...)
	}
	return out[:keyLen]
}

// DeriveMACKey derives the 32-byte SQLCipher 4 HMAC key from an already-derived 32-byte raw encryption key and 16-byte DB salt.
func DeriveMACKey(rawEncKey, dbSalt []byte) []byte {
	macSalt := make([]byte, SaltSize)
	for i := 0; i < SaltSize; i++ {
		macSalt[i] = dbSalt[i] ^ MacSaltXorMask
	}
	return PBKDF2SHA512(rawEncKey, macSalt, MACKDFIter, KeySize)
}

// DeriveRawKeyFromPassphrase derives the 32-byte raw encryption key from a passphrase using 256,000 PBKDF2-HMAC-SHA512 iterations.
func DeriveRawKeyFromPassphrase(passphrase, dbSalt []byte) []byte {
	return PBKDF2SHA512(passphrase, dbSalt, DefaultKDFIter, KeySize)
}

func computePageHMAC(macKey, encPayloadAndIV []byte, pageNo uint32) []byte {
	mac := hmac.New(sha512.New, macKey)
	mac.Write(encPayloadAndIV)
	var pgLE [4]byte
	binary.LittleEndian.PutUint32(pgLE[:], pageNo)
	mac.Write(pgLE[:])
	return mac.Sum(nil)
}

func VerifyRawKeyPage1(candidateRawKey, page1 []byte) bool {
	if len(candidateRawKey) != KeySize || len(page1) < DefaultPageSize {
		return false
	}
	dbSalt := page1[:SaltSize]
	macKey := DeriveMACKey(candidateRawKey, dbSalt)
	macEnd := DefaultPageSize - HMACSize
	expectedMAC := page1[macEnd:DefaultPageSize]
	actualMAC := computePageHMAC(macKey, page1[SaltSize:macEnd], 1)
	return hmac.Equal(actualMAC, expectedMAC)
}

func decryptSinglePage(block cipher.Block, macKey, page []byte, pageNo uint32) ([]byte, error) {
	outPage := make([]byte, DefaultPageSize)
	if isAllZero(page) {
		return outPage, nil
	}
	encStart := 0
	if pageNo == 1 {
		encStart = SaltSize
	}
	ivStart := DefaultPageSize - ReserveSize
	macStart := DefaultPageSize - HMACSize

	expectedMAC := page[macStart:DefaultPageSize]
	actualMAC := computePageHMAC(macKey, page[encStart:macStart], pageNo)
	if !hmac.Equal(actualMAC, expectedMAC) {
		return nil, fmt.Errorf("%w on page %d", ErrHMACMismatch, pageNo)
	}

	iv := page[ivStart:macStart]
	ciphertext := page[encStart:ivStart]

	if pageNo == 1 {
		copy(outPage[:SaltSize], SQLiteHeaderMagic)
		cipher.NewCBCDecrypter(block, iv).CryptBlocks(outPage[SaltSize:ivStart], ciphertext)
		outPage[20] = byte(ReserveSize)
	} else {
		cipher.NewCBCDecrypter(block, iv).CryptBlocks(outPage[:ivStart], ciphertext)
	}
	return outPage, nil
}

func DecryptDatabasePages(rawEncKey, encryptedDB []byte) ([]byte, error) {
	if len(rawEncKey) != KeySize {
		return nil, ErrInvalidKeySize
	}
	if len(encryptedDB) < DefaultPageSize || len(encryptedDB)%DefaultPageSize != 0 {
		return nil, ErrInvalidDBSize
	}
	dbSalt := encryptedDB[:SaltSize]
	macKey := DeriveMACKey(rawEncKey, dbSalt)
	block, err := aes.NewCipher(rawEncKey)
	if err != nil {
		return nil, err
	}

	numPages := len(encryptedDB) / DefaultPageSize
	plainDB := make([]byte, len(encryptedDB))

	for idx := 0; idx < numPages; idx++ {
		pageNo := uint32(idx + 1)
		page := encryptedDB[idx*DefaultPageSize : (idx+1)*DefaultPageSize]
		decPage, decErr := decryptSinglePage(block, macKey, page, pageNo)
		if decErr != nil {
			return nil, decErr
		}
		copy(plainDB[idx*DefaultPageSize:(idx+1)*DefaultPageSize], decPage)
	}

	return plainDB, nil
}

type stagedWALFrame struct {
	pageNo uint32
	plain  []byte
}

func ApplyWALFrames(rawEncKey, dbSalt, plainDB, walBytes []byte) ([]byte, int, error) {
	if len(walBytes) < WALHeaderSize+WALFrameHeaderSize+DefaultPageSize {
		return plainDB, 0, nil
	}
	magic := binary.BigEndian.Uint32(walBytes[0:4])
	if magic != WALMagicLE && magic != WALMagicBE {
		return plainDB, 0, ErrInvalidWAL
	}
	pageSize := binary.BigEndian.Uint32(walBytes[8:12])
	if pageSize != DefaultPageSize {
		return plainDB, 0, nil
	}
	walSalt1 := binary.BigEndian.Uint32(walBytes[16:20])
	walSalt2 := binary.BigEndian.Uint32(walBytes[20:24])

	var block cipher.Block
	var macKey []byte
	isEncrypted := len(rawEncKey) == KeySize && len(dbSalt) == SaltSize
	if isEncrypted {
		var err error
		block, err = aes.NewCipher(rawEncKey)
		if err != nil {
			return plainDB, 0, err
		}
		macKey = DeriveMACKey(rawEncKey, dbSalt)
	}

	out := make([]byte, len(plainDB))
	copy(out, plainDB)

	const frameStride = WALFrameHeaderSize + DefaultPageSize
	var staged []stagedWALFrame
	committedTx := 0

	for off := WALHeaderSize; off+frameStride <= len(walBytes); off += frameStride {
		fhdr := walBytes[off : off+WALFrameHeaderSize]
		fdata := walBytes[off+WALFrameHeaderSize : off+frameStride]

		pageNo := binary.BigEndian.Uint32(fhdr[0:4])
		commitPages := binary.BigEndian.Uint32(fhdr[4:8])
		fSalt1 := binary.BigEndian.Uint32(fhdr[8:12])
		fSalt2 := binary.BigEndian.Uint32(fhdr[12:16])

		if pageNo == 0 || fSalt1 != walSalt1 || fSalt2 != walSalt2 {
			break
		}

		var plainPage []byte
		if isEncrypted {
			dec, err := decryptSinglePage(block, macKey, fdata, pageNo)
			if err != nil {
				break
			}
			plainPage = dec
		} else {
			plainPage = make([]byte, DefaultPageSize)
			copy(plainPage, fdata)
		}

		staged = append(staged, stagedWALFrame{pageNo: pageNo, plain: plainPage})

		if commitPages > 0 {
			neededBytes := int(commitPages) * DefaultPageSize
			for _, sf := range staged {
				endByte := int(sf.pageNo) * DefaultPageSize
				if endByte > neededBytes {
					neededBytes = endByte
				}
			}
			if neededBytes > len(out) {
				grown := make([]byte, neededBytes)
				copy(grown, out)
				out = grown
			}
			for _, sf := range staged {
				dstOff := int(sf.pageNo-1) * DefaultPageSize
				copy(out[dstOff:dstOff+DefaultPageSize], sf.plain)
			}
			targetLen := int(commitPages) * DefaultPageSize
			if targetLen >= DefaultPageSize && targetLen <= len(out) {
				out = out[:targetLen]
			}
			staged = staged[:0]
			committedTx++
		}
	}

	return out, committedTx, nil
}

func encryptSinglePage(block cipher.Block, macKey, dbSalt, inPage []byte, pageNo uint32) ([]byte, error) {
	outPage := make([]byte, DefaultPageSize)
	ivStart := DefaultPageSize - ReserveSize
	macStart := DefaultPageSize - HMACSize
	iv := outPage[ivStart:macStart]
	if _, err := rand.Read(iv); err != nil {
		return nil, err
	}
	encStart := 0
	if pageNo == 1 {
		encStart = SaltSize
		copy(outPage[:SaltSize], dbSalt)
	}
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(outPage[encStart:ivStart], inPage[encStart:ivStart])
	mac := computePageHMAC(macKey, outPage[encStart:macStart], pageNo)
	copy(outPage[macStart:DefaultPageSize], mac)
	return outPage, nil
}

func EncryptDatabasePages(rawEncKey, dbSalt, plainDB []byte) ([]byte, error) {
	if len(rawEncKey) != KeySize || len(dbSalt) != SaltSize {
		return nil, ErrInvalidKeySize
	}
	if len(plainDB) < DefaultPageSize || len(plainDB)%DefaultPageSize != 0 {
		return nil, ErrInvalidDBSize
	}
	macKey := DeriveMACKey(rawEncKey, dbSalt)
	block, err := aes.NewCipher(rawEncKey)
	if err != nil {
		return nil, err
	}

	numPages := len(plainDB) / DefaultPageSize
	encDB := make([]byte, len(plainDB))

	for idx := 0; idx < numPages; idx++ {
		pageNo := uint32(idx + 1)
		inPage := plainDB[idx*DefaultPageSize : (idx+1)*DefaultPageSize]
		encPage, err := encryptSinglePage(block, macKey, dbSalt, inPage, pageNo)
		if err != nil {
			return nil, err
		}
		copy(encDB[idx*DefaultPageSize:(idx+1)*DefaultPageSize], encPage)
	}
	return encDB, nil
}

func EncryptWALFrame(rawEncKey, dbSalt, plainPage []byte, pageNo uint32) ([]byte, error) {
	if len(rawEncKey) != KeySize || len(dbSalt) != SaltSize {
		return nil, ErrInvalidKeySize
	}
	if len(plainPage) != DefaultPageSize {
		return nil, ErrInvalidDBSize
	}
	macKey := DeriveMACKey(rawEncKey, dbSalt)
	block, err := aes.NewCipher(rawEncKey)
	if err != nil {
		return nil, err
	}
	return encryptSinglePage(block, macKey, dbSalt, plainPage, pageNo)
}

func isAllZero(b []byte) bool {
	for _, v := range b {
		if v != 0 {
			return false
		}
	}
	return true
}

func FindKeyInMemoryBuffer(memChunk, page1 []byte) ([]byte, bool) {
	if len(page1) < DefaultPageSize || len(memChunk) < KeySize {
		return nil, false
	}
	dbSalt := page1[:SaltSize]
	saltHexLower := []byte(hex.EncodeToString(dbSalt))
	saltHexUpper := bytes.ToUpper(saltHexLower)

	for _, anchor := range [][]byte{saltHexLower, saltHexUpper} {
		searchFrom := 0
		for searchFrom < len(memChunk) {
			idx := bytes.Index(memChunk[searchFrom:], anchor)
			if idx < 0 {
				break
			}
			absIdx := searchFrom + idx
			searchFrom = absIdx + 2
			if absIdx >= 64 {
				candHex := memChunk[absIdx-64 : absIdx]
				candRaw := make([]byte, KeySize)
				if n, err := hex.Decode(candRaw, candHex); err == nil && n == KeySize {
					if VerifyRawKeyPage1(candRaw, page1) {
						return candRaw, true
					}
				}
			}
		}
	}

	searchFrom := 0
	for searchFrom < len(memChunk) {
		idx := bytes.Index(memChunk[searchFrom:], dbSalt)
		if idx < 0 {
			break
		}
		absIdx := searchFrom + idx
		searchFrom = absIdx + 4

		winStart := absIdx - 160
		if winStart < 0 {
			winStart = 0
		}
		winStart &^= 7
		winEnd := absIdx + SaltSize + 160
		if winEnd > len(memChunk)-KeySize {
			winEnd = len(memChunk) - KeySize
		}
		for pos := winStart; pos <= winEnd; pos += 4 {
			cand := memChunk[pos : pos+KeySize]
			if isAllZero(cand) {
				continue
			}
			if VerifyRawKeyPage1(cand, page1) {
				out := make([]byte, KeySize)
				copy(out, cand)
				return out, true
			}
		}
	}

	return nil, false
}

func ScanLinuxProcessMemory(pid int, dbPath string) ([]byte, error) {
	dbFile, err := os.Open(dbPath)
	if err != nil {
		return nil, err
	}
	defer dbFile.Close()

	page1 := make([]byte, DefaultPageSize)
	if _, err := io.ReadFull(dbFile, page1); err != nil {
		return nil, ErrInvalidDBSize
	}

	mapsFile, err := os.Open(fmt.Sprintf("/proc/%d/maps", pid))
	if err != nil {
		return nil, err
	}
	defer mapsFile.Close()

	memFile, err := os.Open(fmt.Sprintf("/proc/%d/mem", pid))
	if err != nil {
		return nil, err
	}
	defer memFile.Close()

	const chunkBytes = 4 * 1024 * 1024
	buf := make([]byte, chunkBytes+256)

	scanner := bufio.NewScanner(mapsFile)
	for scanner.Scan() {
		line := scanner.Text()
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		perms := fields[1]
		if !strings.HasPrefix(perms, "rw-p") {
			continue
		}
		addrParts := strings.SplitN(fields[0], "-", 2)
		if len(addrParts) != 2 {
			continue
		}
		startAddr, err1 := strconv.ParseUint(addrParts[0], 16, 64)
		endAddr, err2 := strconv.ParseUint(addrParts[1], 16, 64)
		if err1 != nil || err2 != nil || endAddr <= startAddr {
			continue
		}
		regionSize := endAddr - startAddr
		if regionSize > 512*1024*1024 {
			continue
		}

		for offset := startAddr; offset < endAddr; offset += chunkBytes {
			toRead := int(endAddr - offset)
			if toRead > len(buf) {
				toRead = len(buf)
			}
			n, _ := memFile.ReadAt(buf[:toRead], int64(offset))
			if n >= KeySize {
				if key, ok := FindKeyInMemoryBuffer(buf[:n], page1); ok {
					return key, nil
				}
			}
		}
	}
	return nil, ErrKeyNotFound
}

var imageMagicHeaders = []struct {
	ext   string
	magic []byte
}{
	{".jpg", []byte{0xFF, 0xD8, 0xFF}},
	{".png", []byte{0x89, 0x50, 0x4E, 0x47}},
	{".gif", []byte{'G', 'I', 'F', '8'}},
	{".webp", []byte{'R', 'I', 'F', 'F'}},
	{".bmp", []byte{'B', 'M'}},
}

func UnmaskDatImage(dat []byte) (decoded []byte, ext string, xorKey byte, ok bool) {
	if len(dat) < 12 {
		return nil, "", 0, false
	}
	for _, h := range imageMagicHeaders {
		k := dat[0] ^ h.magic[0]
		matched := true
		for i := 1; i < len(h.magic); i++ {
			if (dat[i] ^ k) != h.magic[i] {
				matched = false
				break
			}
		}
		if !matched {
			continue
		}
		if h.ext == ".webp" {
			webpSig := []byte("WEBP")
			for i := 0; i < 4; i++ {
				if (dat[8+i] ^ k) != webpSig[i] {
					matched = false
					break
				}
			}
			if !matched {
				continue
			}
		}
		out := make([]byte, len(dat))
		for i, b := range dat {
			out[i] = b ^ k
		}
		return out, h.ext, k, true
	}
	return nil, "", 0, false
}
