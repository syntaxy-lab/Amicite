package sqlite3read

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strings"
	"unicode/utf8"
)

var (
	sqliteMagic      = []byte("SQLite format 3\x00")
	ErrNotSQLite3    = errors.New("sqlite3read: invalid SQLite 3 file header")
	ErrCorruptPage   = errors.New("sqlite3read: corrupt B-tree page or out-of-bounds offset")
	ErrTableNotFound = errors.New("sqlite3read: table not found")
)

type ColumnSpec struct {
	Name          string
	IsRowIDAlias  bool
}

type TableSchema struct {
	Name     string
	RootPage uint32
	SQL      string
	Columns  []ColumnSpec
}

type Row map[string]any

// DB is a pure-Go, zero-CGO, zero-dependency SQLite 3 read-only B-tree database reader.
// It natively supports SQLCipher-decrypted databases that retain non-zero reservedBytesPerPage (e.g. 80 bytes).
type DB struct {
	data        []byte
	pageSize    int
	usableSize  int
	numPages    int
	tablesLower map[string]TableSchema
}

// OpenBytes parses an in-memory SQLite 3 database buffer and indexes all tables from sqlite_schema (Page 1).
func OpenBytes(data []byte) (*DB, error) {
	if len(data) < 100 || !bytes.Equal(data[:16], sqliteMagic) {
		return nil, ErrNotSQLite3
	}
	rawPageSize := int(binary.BigEndian.Uint16(data[16:18]))
	if rawPageSize == 1 {
		rawPageSize = 65536
	}
	if rawPageSize < 512 || (rawPageSize&(rawPageSize-1)) != 0 || len(data) < rawPageSize {
		return nil, ErrNotSQLite3
	}
	reserved := int(data[20])
	usable := rawPageSize - reserved
	if usable < 480 {
		return nil, ErrCorruptPage
	}
	db := &DB{
		data:        data,
		pageSize:    rawPageSize,
		usableSize:  usable,
		numPages:    len(data) / rawPageSize,
		tablesLower: make(map[string]TableSchema),
	}
	if err := db.loadSchema(); err != nil {
		return nil, err
	}
	return db, nil
}

func (db *DB) TableNames() []string {
	out := make([]string, 0, len(db.tablesLower))
	for _, t := range db.tablesLower {
		out = append(out, t.Name)
	}
	return out
}

func (db *DB) HasTable(name string) bool {
	_, ok := db.tablesLower[strings.ToLower(strings.TrimSpace(name))]
	return ok
}

func (db *DB) ScanTable(tableName string, fn func(rowid int64, row Row) bool) error {
	schema, ok := db.tablesLower[strings.ToLower(strings.TrimSpace(tableName))]
	if !ok {
		return fmt.Errorf("%w: %s", ErrTableNotFound, tableName)
	}
	visited := make(map[uint32]bool)
	_, err := db.walkTableBTree(schema.RootPage, visited, func(rowid int64, vals []any) bool {
		row := make(Row, len(schema.Columns)+1)
		row["_rowid_"] = rowid
		for i, col := range schema.Columns {
			key := strings.ToLower(col.Name)
			if col.IsRowIDAlias {
				if i < len(vals) && vals[i] != nil {
					row[key] = vals[i]
				} else {
					row[key] = rowid
				}
			} else if i < len(vals) {
				row[key] = vals[i]
			} else {
				row[key] = nil
			}
		}
		return fn(rowid, row)
	})
	return err
}

func (db *DB) ReadAllRows(tableName string) ([]Row, error) {
	var rows []Row
	err := db.ScanTable(tableName, func(_ int64, row Row) bool {
		rows = append(rows, row)
		return true
	})
	return rows, err
}

func (db *DB) loadSchema() error {
	visited := make(map[uint32]bool)
	_, err := db.walkTableBTree(1, visited, func(_ int64, vals []any) bool {
		// sqlite_schema columns: 0=type, 1=name, 2=tbl_name, 3=rootpage, 4=sql
		if len(vals) < 5 {
			return true
		}
		objType := AsString(vals[0])
		if !strings.EqualFold(objType, "table") {
			return true
		}
		tblName := AsString(vals[2])
		if tblName == "" {
			tblName = AsString(vals[1])
		}
		rootPage := AsInt64(vals[3])
		sqlText := AsString(vals[4])
		if tblName == "" || rootPage <= 0 {
			return true
		}
		cols := parseCreateTableColumns(sqlText)
		db.tablesLower[strings.ToLower(tblName)] = TableSchema{
			Name:     tblName,
			RootPage: uint32(rootPage),
			SQL:      sqlText,
			Columns:  cols,
		}
		return true
	})
	return err
}

func (db *DB) getPage(pageNo uint32) ([]byte, int, error) {
	if pageNo == 0 || int(pageNo) > db.numPages {
		return nil, 0, ErrCorruptPage
	}
	start := int(pageNo-1) * db.pageSize
	end := start + db.usableSize
	if end > len(db.data) {
		return nil, 0, ErrCorruptPage
	}
	hdrOff := 0
	if pageNo == 1 {
		hdrOff = 100
	}
	return db.data[start:end], hdrOff, nil
}

func (db *DB) walkTableBTree(pageNo uint32, visited map[uint32]bool, emit func(rowid int64, vals []any) bool) (bool, error) {
	if visited[pageNo] {
		return false, ErrCorruptPage
	}
	visited[pageNo] = true

	page, hdrOff, err := db.getPage(pageNo)
	if err != nil {
		return false, err
	}
	if hdrOff+8 > len(page) {
		return false, ErrCorruptPage
	}
	pageType := page[hdrOff]
	cellCount := int(binary.BigEndian.Uint16(page[hdrOff+3 : hdrOff+5]))

	switch pageType {
	case 0x05: // Interior Table B-Tree Page
		if hdrOff+12+cellCount*2 > len(page) {
			return false, ErrCorruptPage
		}
		rightChild := binary.BigEndian.Uint32(page[hdrOff+8 : hdrOff+12])
		ptrBase := hdrOff + 12
		for i := 0; i < cellCount; i++ {
			cellOff := int(binary.BigEndian.Uint16(page[ptrBase+i*2 : ptrBase+i*2+2]))
			if cellOff+4 > len(page) {
				return false, ErrCorruptPage
			}
			leftChild := binary.BigEndian.Uint32(page[cellOff : cellOff+4])
			cont, err := db.walkTableBTree(leftChild, visited, emit)
			if err != nil || !cont {
				return cont, err
			}
		}
		return db.walkTableBTree(rightChild, visited, emit)

	case 0x0d: // Leaf Table B-Tree Page
		if hdrOff+8+cellCount*2 > len(page) {
			return false, ErrCorruptPage
		}
		ptrBase := hdrOff + 8
		for i := 0; i < cellCount; i++ {
			cellOff := int(binary.BigEndian.Uint16(page[ptrBase+i*2 : ptrBase+i*2+2]))
			if cellOff >= len(page) {
				return false, ErrCorruptPage
			}
			payloadLen64, n1 := readSQLiteVarint(page[cellOff:])
			if n1 <= 0 || payloadLen64 < 0 || payloadLen64 > 64*1024*1024 {
				return false, ErrCorruptPage
			}
			rowid, n2 := readSQLiteVarint(page[cellOff+n1:])
			if n2 <= 0 {
				return false, ErrCorruptPage
			}
			recStart := cellOff + n1 + n2
			payload, err := db.extractLeafPayload(page, recStart, int(payloadLen64))
			if err != nil {
				return false, err
			}
			vals, err := decodeRecord(payload)
			if err != nil {
				return false, err
			}
			if !emit(rowid, vals) {
				return false, nil
			}
		}
		return true, nil

	default:
		return false, ErrCorruptPage
	}
}

func (db *DB) extractLeafPayload(page []byte, recStart int, totalLen int) ([]byte, error) {
	u := db.usableSize
	maxLocal := u - 35
	if totalLen <= maxLocal {
		if recStart+totalLen > len(page) {
			return nil, ErrCorruptPage
		}
		return page[recStart : recStart+totalLen], nil
	}
	minLocal := ((u-12)*32/255) - 23
	k := minLocal + ((totalLen - minLocal) % (u - 4))
	localLen := minLocal
	if k <= maxLocal {
		localLen = k
	}
	if recStart+localLen+4 > len(page) {
		return nil, ErrCorruptPage
	}
	out := make([]byte, 0, totalLen)
	out = append(out, page[recStart:recStart+localLen]...)
	ovfPageNo := binary.BigEndian.Uint32(page[recStart+localLen : recStart+localLen+4])
	seenOvf := 0
	for len(out) < totalLen && ovfPageNo != 0 {
		seenOvf++
		if seenOvf > db.numPages {
			return nil, ErrCorruptPage
		}
		ovfPage, _, err := db.getPage(ovfPageNo)
		if err != nil || len(ovfPage) < 4 {
			return nil, ErrCorruptPage
		}
		nextOvf := binary.BigEndian.Uint32(ovfPage[0:4])
		chunk := ovfPage[4:]
		need := totalLen - len(out)
		if need < len(chunk) {
			chunk = chunk[:need]
		}
		out = append(out, chunk...)
		ovfPageNo = nextOvf
	}
	if len(out) != totalLen {
		return nil, ErrCorruptPage
	}
	return out, nil
}

func readSQLiteVarint(b []byte) (int64, int) {
	var v uint64
	for i := 0; i < 8 && i < len(b); i++ {
		v = (v << 7) | uint64(b[i]&0x7f)
		if (b[i] & 0x80) == 0 {
			return int64(v), i + 1
		}
	}
	if len(b) >= 9 {
		v = (v << 8) | uint64(b[8])
		return int64(v), 9
	}
	return 0, 0
}

func decodeRecord(rec []byte) ([]any, error) {
	if len(rec) == 0 {
		return nil, nil
	}
	hdrLen64, n := readSQLiteVarint(rec)
	hdrLen := int(hdrLen64)
	if n <= 0 || hdrLen < n || hdrLen > len(rec) {
		return nil, ErrCorruptPage
	}
	var serials []int64
	pos := n
	for pos < hdrLen {
		st, sn := readSQLiteVarint(rec[pos:hdrLen])
		if sn <= 0 {
			return nil, ErrCorruptPage
		}
		serials = append(serials, st)
		pos += sn
	}

	vals := make([]any, len(serials))
	bodyPos := hdrLen
	for i, st := range serials {
		switch st {
		case 0:
			vals[i] = nil
		case 1:
			if bodyPos+1 > len(rec) {
				return nil, ErrCorruptPage
			}
			vals[i] = int64(int8(rec[bodyPos]))
			bodyPos += 1
		case 2:
			if bodyPos+2 > len(rec) {
				return nil, ErrCorruptPage
			}
			vals[i] = int64(int16(binary.BigEndian.Uint16(rec[bodyPos : bodyPos+2])))
			bodyPos += 2
		case 3:
			if bodyPos+3 > len(rec) {
				return nil, ErrCorruptPage
			}
			u := uint32(rec[bodyPos])<<16 | uint32(rec[bodyPos+1])<<8 | uint32(rec[bodyPos+2])
			if (u & 0x800000) != 0 {
				u |= 0xff000000
			}
			vals[i] = int64(int32(u))
			bodyPos += 3
		case 4:
			if bodyPos+4 > len(rec) {
				return nil, ErrCorruptPage
			}
			vals[i] = int64(int32(binary.BigEndian.Uint32(rec[bodyPos : bodyPos+4])))
			bodyPos += 4
		case 5:
			if bodyPos+6 > len(rec) {
				return nil, ErrCorruptPage
			}
			var u uint64
			for k := 0; k < 6; k++ {
				u = (u << 8) | uint64(rec[bodyPos+k])
			}
			if (u & 0x0000800000000000) != 0 {
				u |= 0xffff000000000000
			}
			vals[i] = int64(u)
			bodyPos += 6
		case 6:
			if bodyPos+8 > len(rec) {
				return nil, ErrCorruptPage
			}
			vals[i] = int64(binary.BigEndian.Uint64(rec[bodyPos : bodyPos+8]))
			bodyPos += 8
		case 7:
			if bodyPos+8 > len(rec) {
				return nil, ErrCorruptPage
			}
			vals[i] = math.Float64frombits(binary.BigEndian.Uint64(rec[bodyPos : bodyPos+8]))
			bodyPos += 8
		case 8:
			vals[i] = int64(0)
		case 9:
			vals[i] = int64(1)
		default:
			if st >= 12 && st%2 == 0 {
				blen := int((st - 12) / 2)
				if bodyPos+blen > len(rec) {
					return nil, ErrCorruptPage
				}
				cp := make([]byte, blen)
				copy(cp, rec[bodyPos:bodyPos+blen])
				vals[i] = cp
				bodyPos += blen
			} else if st >= 13 && st%2 == 1 {
				slen := int((st - 13) / 2)
				if bodyPos+slen > len(rec) {
					return nil, ErrCorruptPage
				}
				vals[i] = string(rec[bodyPos : bodyPos+slen])
				bodyPos += slen
			} else {
				return nil, ErrCorruptPage
			}
		}
	}
	return vals, nil
}

func parseCreateTableColumns(sqlText string) []ColumnSpec {
	openIdx := strings.IndexByte(sqlText, '(')
	closeIdx := strings.LastIndexByte(sqlText, ')')
	if openIdx < 0 || closeIdx <= openIdx {
		return nil
	}
	body := sqlText[openIdx+1 : closeIdx]
	parts := splitSQLTopLevel(body)
	var cols []ColumnSpec
	hasWithoutRowID := strings.Contains(strings.ToUpper(sqlText[closeIdx:]), "WITHOUT ROWID")

	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			continue
		}
		upper := strings.ToUpper(trimmed)
		if strings.HasPrefix(upper, "PRIMARY ") ||
			strings.HasPrefix(upper, "UNIQUE ") ||
			strings.HasPrefix(upper, "CHECK ") ||
			strings.HasPrefix(upper, "CHECK(") ||
			strings.HasPrefix(upper, "FOREIGN ") ||
			strings.HasPrefix(upper, "CONSTRAINT ") {
			continue
		}
		name, rest := extractLeadingIdentifier(trimmed)
		if name == "" {
			continue
		}
		upperRest := " " + strings.Join(strings.Fields(strings.ToUpper(rest)), " ") + " "
		isAlias := !hasWithoutRowID &&
			strings.HasPrefix(strings.TrimSpace(upperRest), "INTEGER ") &&
			strings.Contains(upperRest, " PRIMARY KEY") &&
			!strings.Contains(upperRest, " PRIMARY KEY DESC")
		cols = append(cols, ColumnSpec{
			Name:         name,
			IsRowIDAlias: isAlias,
		})
	}
	return cols
}

func splitSQLTopLevel(s string) []string {
	var parts []string
	depth := 0
	var quote byte
	start := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote || (quote == '[' && c == ']') {
				quote = 0
			}
			continue
		}
		switch c {
		case '\'', '"', '`', '[':
			quote = c
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				parts = append(parts, s[start:i])
				start = i + 1
			}
		}
	}
	parts = append(parts, s[start:])
	return parts
}

func extractLeadingIdentifier(def string) (string, string) {
	if def == "" {
		return "", ""
	}
	switch def[0] {
	case '"', '`', '\'':
		q := def[0]
		end := strings.IndexByte(def[1:], q)
		if end >= 0 {
			return def[1 : 1+end], def[2+end:]
		}
	case '[':
		end := strings.IndexByte(def[1:], ']')
		if end >= 0 {
			return def[1 : 1+end], def[2+end:]
		}
	}
	for i := 0; i < len(def); i++ {
		c := def[i]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '(' {
			return def[:i], def[i:]
		}
	}
	return def, ""
}

func AsString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []byte:
		if utf8.Valid(x) {
			return string(x)
		}
		return ""
	case int64:
		return fmt.Sprintf("%d", x)
	case float64:
		return fmt.Sprintf("%.0f", x)
	default:
		return ""
	}
}

func AsBytes(v any) []byte {
	switch x := v.(type) {
	case []byte:
		return x
	case string:
		return []byte(x)
	default:
		return nil
	}
}

func AsInt64(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case float64:
		return int64(x)
	case string:
		var n int64
		_, _ = fmt.Sscanf(x, "%d", &n)
		return n
	default:
		return 0
	}
}
