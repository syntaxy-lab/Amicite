#!/usr/bin/env python3
"""Automatic Linux WeChat 4.1+ WCDB passphrase capture for amicite-protocol.
Dynamically locates the WCDB CipherConfig hook via ELF64 .rodata/.text analysis,
attaches GDB briefly to capture the 32-byte passphrase, detaches immediately,
verifies via PBKDF2-HMAC-SHA512 + page-1 HMAC-SHA512, and binds via /api/wx/db_key.
Never logs secret key material.

Compliance & Disclaimer / 合规与免责声明:
- Intended strictly for backing up and archiving the user's OWN local chat history
  (personal data portability & educational/interoperability research only).
- Does NOT modify client behavior, automate messaging, bypass authentication, or
  redistribute any proprietary binaries.
- Strictly prohibited for unauthorized access to third-party data, privacy violations,
  or commercial use. Any risk or liability arising from misuse is solely the user's.
- Notice & Takedown: If any rights holder believes this script raises compliance
  concerns, please contact the author/maintainer for prompt removal.
"""
import argparse
import hashlib
import hmac
import json
import os
import pathlib
import re
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request

ANCHOR_STRING = b"com.Tencent.WCDB.Config.Cipher"
LEA_RSI = b"\x48\x8D\x35"
LEA_RDI = b"\x48\x8D\x3D"
FUNC_HEAD = b"\x55\x41\x57"
PAGE_SZ = 4096
SALT_SZ = 16
HMAC_SZ = 64


def log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] [wcdb-auto-capture] {msg}", file=sys.stderr, flush=True)


def find_hook_offset(binary_path: pathlib.Path) -> int:
    data = binary_path.read_bytes()
    if data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
        raise RuntimeError(f"unsupported ELF: {binary_path}")
    (_, machine, _, _, _, shoff, _, _, _, _, shentsize, shnum, shstrndx) = struct.unpack_from(
        "<HHIQQQIHHHHHH", data, 16
    )
    if machine != 62:
        raise RuntimeError(f"unsupported arch: {machine}")
    sections_raw = []
    for i in range(shnum):
        off = shoff + i * shentsize
        sh_name, _, _, sh_addr, sh_offset, sh_size = struct.unpack_from("<IIQQQQIIQQ", data, off)[:6]
        sections_raw.append((sh_name, sh_addr, sh_offset, sh_size))
    _, _, shstr_off, shstr_sz = sections_raw[shstrndx]
    shstr = data[shstr_off : shstr_off + shstr_sz]
    secs = {}
    for sh_name, sh_addr, sh_offset, sh_size in sections_raw:
        end = shstr.find(b"\0", sh_name)
        name = shstr[sh_name:end].decode("utf-8", errors="replace")
        if name:
            secs[name] = (sh_addr, data[sh_offset : sh_offset + sh_size])
    ro_addr, ro_data = secs[".rodata"]
    tx_addr, tx_data = secs[".text"]

    def find_refs(opcode: bytes, target_va: int) -> list[int]:
        hits = []
        pos = 0
        while True:
            idx = tx_data.find(opcode, pos)
            if idx < 0 or idx + 7 > len(tx_data):
                break
            disp = struct.unpack_from("<i", tx_data, idx + 3)[0]
            if tx_addr + idx + 7 + disp == target_va:
                hits.append(idx)
            pos = idx + 1
        return hits

    cands = []
    pos = 0
    while True:
        aoff = ro_data.find(ANCHOR_STRING, pos)
        if aoff < 0:
            break
        pos = aoff + 1
        ava = ro_addr + aoff
        for r1 in find_refs(LEA_RSI, ava):
            if r1 >= 7 and tx_data[r1 - 7 : r1 - 4] == LEA_RDI:
                unk_disp = struct.unpack_from("<i", tx_data, r1 - 4)[0]
                unk_va = tx_addr + r1 + unk_disp
                for r2 in find_refs(LEA_RSI, unk_va):
                    for co in range(r2, max(0, r2 - 0x500) - 1, -1):
                        if tx_data[co : co + 3] == FUNC_HEAD:
                            va = tx_addr + co
                            if va not in cands:
                                cands.append(va)
                            break
    if not cands:
        raise RuntimeError("hook offset not found")
    return sorted(cands)[0]


def find_runtime_base(pid: int, binary_name: str) -> int:
    # For PIE ELF64, the load base is the mapping with file offset == 0
    first_match = None
    with open(f"/proc/{pid}/maps", "r", encoding="utf-8") as f:
        for line in f:
            parts = line.split()
            if len(parts) < 6 or not parts[5].endswith("/" + binary_name):
                continue
            start = int(parts[0].split("-")[0], 16)
            file_off = int(parts[2], 16)
            if first_match is None:
                first_match = start
            if file_off == 0:
                return start
    if first_match is not None:
        return first_match
    raise RuntimeError(f"runtime base not found for pid={pid}")


def canonical_wxid(dirname: str) -> str:
    idx = dirname.rfind("_")
    if idx > 4 and len(dirname) - idx - 1 == 4 and dirname[idx + 1 :].isalnum():
        return dirname[:idx]
    return dirname


def find_contact_db(slot_home: pathlib.Path) -> tuple[str, pathlib.Path] | None:
    for rel in ("xwechat_files", "Documents/xwechat_files", "Documents/app_data/xwechat_files"):
        root = slot_home / rel
        if not root.is_dir():
            continue
        for ent in sorted(root.iterdir()):
            if not ent.is_dir() or ent.name in ("all_users", "Backup", "WMPF") or ent.name.startswith("."):
                continue
            cdb = ent / "db_storage" / "contact" / "contact.db"
            if cdb.is_file() and cdb.stat().st_size >= PAGE_SZ:
                return canonical_wxid(ent.name), cdb
    return None


def verify_passphrase(pass_bytes: bytes, db_path: pathlib.Path) -> bool:
    p1 = db_path.read_bytes()[:PAGE_SZ]
    if len(p1) < PAGE_SZ:
        return False
    salt = p1[:SALT_SZ]
    raw_key = hashlib.pbkdf2_hmac("sha512", pass_bytes, salt, 256000, 32)
    mac_salt = bytes(b ^ 0x3A for b in salt)
    mac_key = hashlib.pbkdf2_hmac("sha512", raw_key, mac_salt, 2, 32)
    actual = hmac.new(mac_key, p1[SALT_SZ : PAGE_SZ - HMAC_SZ] + struct.pack("<I", 1), hashlib.sha512).digest()
    return hmac.compare_digest(actual, p1[PAGE_SZ - HMAC_SZ :])



def extract_img_aes_key_passive(pid: int, base: int, slot_home: pathlib.Path, wxid: str):
    """Passively read V2 image AES key from Linux WeChat 4.1.13 x86_64 AccountService+0x228
    (best-effort, fails safely on other versions) and detect JPEG XOR tail key."""
    img_aes_hex = ""
    img_xor = 0
    try:
        mask = bytes.fromhex("109bb0be640bf75181eb93376fff1dcdad42b637ab0b6f276c6f3117607b5fc3")
        fd = os.open(f"/proc/{pid}/mem", os.O_RDONLY)
        try:
            def rmem(addr, sz):
                os.lseek(fd, addr, os.SEEK_SET)
                return os.read(fd, sz)
            mgr = struct.unpack("<Q", rmem(base + 0xacef7d0, 8))[0]
            acct = struct.unpack("<Q", rmem(mgr + 0x68, 8))[0] if mgr else 0
            if acct:
                sraw = rmem(acct + 0x228, 24)
                b0 = sraw[0]
                if b0 & 1:
                    slen = struct.unpack_from("<Q", sraw, 8)[0]
                    sptr = struct.unpack_from("<Q", sraw, 16)[0]
                    obf = rmem(sptr, slen) if (0 < slen <= 128 and sptr) else b""
                else:
                    obf = sraw[1 : 1 + (b0 >> 1)]
                if len(obf) >= 16:
                    plain = bytes(obf[i] ^ mask[i % len(mask)] for i in range(len(obf)))
                    if all(chr(c) in "0123456789abcdefABCDEF" for c in plain[:16]):
                        img_aes_hex = plain[:16].hex()
        finally:
            os.close(fd)
    except Exception:
        pass
    try:
        for dat in slot_home.rglob("*_t.dat"):
            b = dat.read_bytes()
            if len(b) > 40 and b[:6] == b"\x07\x08V2\x08\x07":
                for off in (-2, -26):
                    if len(b) >= abs(off):
                        k1 = b[off] ^ 0xFF
                        k2 = b[off + 1] ^ 0xD9
                        if k1 == k2 and k1 != 0:
                            img_xor = k1
                            break
                if img_xor:
                    break
    except Exception:
        pass
    return img_aes_hex, img_xor

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--home", required=True)
    ap.add_argument("--api", default="http://127.0.0.1:20365/api/wx/db_key")
    ap.add_argument("--timeout", type=int, default=600)
    args = ap.parse_args()

    slot_home = pathlib.Path(args.home)
    bin_path = pathlib.Path(os.readlink(f"/proc/{args.pid}/exe"))
    hook_off = find_hook_offset(bin_path)
    base = find_runtime_base(args.pid, bin_path.name)
    bp_addr = base + hook_off
    log(f"attaching gdb to pid={args.pid} bin={bin_path} base=0x{base:x} bp=0x{bp_addr:x}")

    out_fd, out_path = tempfile.mkstemp(prefix="wcdb_cap_", suffix=".txt")
    os.close(out_fd)
    os.chmod(out_path, 0o600)

    gdb_script = f"""set pagination off
set confirm off
set breakpoint pending on
handle all nostop noprint pass
handle SIGTRAP stop nopass
attach {args.pid}
python
import gdb

out_path = {out_path!r}

class CaptureBP(gdb.Breakpoint):
    def stop(self):
        try:
            inf = gdb.selected_inferior()
            rsi = int(gdb.parse_and_eval("$rsi"))
            rdx = int(gdb.parse_and_eval("$rdx"))
            raw = None
            if rsi and rdx == 32:
                raw = inf.read_memory(rsi, 32).tobytes()
            elif rsi:
                for sz_off, ptr_off in ((16, 8), (8, 0), (24, 16)):
                    try:
                        sz = int(gdb.parse_and_eval(f"*(unsigned long long*)($rsi+{{sz_off}})"))
                        if sz == 32:
                            kp = int(gdb.parse_and_eval(f"*(unsigned long long*)($rsi+{{ptr_off}})"))
                            if kp:
                                raw = inf.read_memory(kp, 32).tobytes()
                                break
                    except Exception:
                        pass
            if raw and len(raw) == 32 and len(set(raw)) >= 8:
                with open(out_path, "w") as f:
                    f.write(raw.hex())
                gdb.execute("detach")
                gdb.execute("quit")
                return True
        except Exception as e:
            print("CAPTURE_ERR=" + str(e))
        return False

CaptureBP("*{bp_addr:#x}")
end
continue
detach
quit
"""
    script_fd, script_path = tempfile.mkstemp(prefix="wcdb_gdb_", suffix=".gdb")
    with os.fdopen(script_fd, "w") as f:
        f.write(gdb_script)

    pass_hex = ""
    try:
        proc = subprocess.Popen(
            ["gdb", "-q", "-batch", "-x", script_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        deadline = time.time() + args.timeout
        while time.time() < deadline:
            if os.path.exists(out_path):
                cand = pathlib.Path(out_path).read_text().strip().lower()
                if len(cand) == 64 and re.fullmatch(r"[0-9a-f]{64}", cand):
                    pass_hex = cand
                    break
            if proc.poll() is not None:
                break
            if not os.path.exists(f"/proc/{args.pid}"):
                break
            time.sleep(0.5)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
        if not pass_hex and os.path.exists(out_path):
            cand = pathlib.Path(out_path).read_text().strip().lower()
            if len(cand) == 64 and re.fullmatch(r"[0-9a-f]{64}", cand):
                pass_hex = cand
    finally:
        for p in (script_path, out_path):
            try:
                os.unlink(p)
            except OSError:
                pass

    if not pass_hex:
        try:
            err_tail = (proc.stderr.read() or "")[-400:].strip()
            out_tail = (proc.stdout.read() or "")[-400:].strip()
        except Exception:
            err_tail, out_tail = "", ""
        log(f"no passphrase captured for pid={args.pid} rc={proc.returncode} err={err_tail!r} out={out_tail!r}")
        return 1

    log(f"captured 32-byte passphrase for pid={args.pid}; waiting for contact.db to verify & bind")
    found = None
    for _ in range(90):
        found = find_contact_db(slot_home)
        if found:
            break
        time.sleep(1.0)
    if not found:
        log("contact.db did not appear within 90s after capture")
        return 2

    wxid, contact_db = found
    pass_bytes = bytes.fromhex(pass_hex)
    if not verify_passphrase(pass_bytes, contact_db):
        log(f"captured candidate failed HMAC-SHA512 verification against {contact_db}")
        return 3

    log(f"HMAC-SHA512 verification PASSED for wxid={wxid}! Persisting keys directly and binding via {args.api}")
    # Derive raw keys for all .db shards under this slot's db_storage and save directly to /data/xwechat/keys/<wxid>.json
    storage_dir = contact_db.parent.parent
    db_keys = {}
    raw_contact_hex = ""
    for db_p in sorted(storage_dir.rglob("*.db")):
        try:
            if not db_p.is_file() or db_p.stat().st_size < PAGE_SZ:
                continue
            p1 = db_p.read_bytes()[:PAGE_SZ]
            salt = p1[:SALT_SZ]
            rk = hashlib.pbkdf2_hmac("sha512", pass_bytes, salt, 256000, 32)
            mk = hashlib.pbkdf2_hmac("sha512", rk, bytes(b ^ 0x3A for b in salt), 2, 32)
            actual = hmac.new(mk, p1[SALT_SZ : PAGE_SZ - HMAC_SZ] + struct.pack("<I", 1), hashlib.sha512).digest()
            if hmac.compare_digest(actual, p1[PAGE_SZ - HMAC_SZ :]):
                rel = db_p.relative_to(storage_dir).as_posix()
                db_keys[rel] = rk.hex()
                if rel == "contact/contact.db" or not raw_contact_hex:
                    raw_contact_hex = rk.hex()
        except Exception:
            pass

    keys_dir = slot_home.parent.parent / "keys"
    keys_dir.mkdir(parents=True, exist_ok=True)
    key_file = keys_dir / f"{wxid}.json"
    prev = {}
    if key_file.exists():
        try:
            prev = json.loads(key_file.read_text(encoding="utf-8"))
        except Exception:
            prev = {}
    merged_db_keys = dict(prev.get("db_keys") or {})
    merged_db_keys.update(db_keys)
    history = list(prev.get("passphrase_history") or [])
    if pass_hex and pass_hex not in history:
        history.append(pass_hex)
    doc = {
        "wxid": wxid,
        "passphrase_hex": pass_hex,
        "raw_key_hex": raw_contact_hex or prev.get("raw_key_hex", ""),
        "db_keys": merged_db_keys,
        "passphrase_history": history,
        "updated_at": int(time.time()),
    }
    cap_aes, cap_xor = extract_img_aes_key_passive(args.pid, base, slot_home, wxid)
    if cap_aes or prev.get("img_aes_key_hex"):
        doc["img_aes_key_hex"] = cap_aes or prev["img_aes_key_hex"]
    if cap_xor or prev.get("img_xor_key"):
        doc["img_xor_key"] = cap_xor or prev["img_xor_key"]
    tmp_file = keys_dir / f".{wxid}.json.tmp"
    tmp_file.write_text(json.dumps(doc), encoding="utf-8")
    os.chmod(tmp_file, 0o600)
    os.replace(tmp_file, key_file)
    log(f"persisted key file {key_file} with {len(db_keys)} verified DB shards")

    # Wait briefly for PollLogin to bind slotsByWxid[wxid] to this slot, then notify /api/wx/db_key (with retries)
    payload = json.dumps({"wxid": wxid, "passphrase": pass_hex}).encode("utf-8")
    for attempt in range(1, 8):
        time.sleep(2.0)
        try:
            req = urllib.request.Request(
                args.api,
                data=payload,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = resp.read().decode("utf-8", errors="replace")
                log(f"db_key API attempt {attempt} response: {body}")
                if '"code":1' in body or '"code": 1' in body:
                    break
        except Exception as e:
            log(f"db_key API attempt {attempt} err: {e}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
