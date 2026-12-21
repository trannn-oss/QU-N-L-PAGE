#!/usr/bin/env python3
"""Extract seed data from the two sheets via Muse's Google Sheets connector.
Excludes ALL credential columns/tabs (PASS/2FA/HOTMAIL/MAIL KP/Cookie,
FACEBOOK USER, VIA, VIA_FB are never read). Output: data/seed.json (gitignored).
"""
import json, re, subprocess, unicodedata, os

CLI = "/opt/hatch/bin/hatch_gws_cli"
# Spreadsheet IDs are private configuration: pass via environment, never commit.
F1 = os.environ.get("SHEET_PAGE_TRAFFIC_ID", "")
F2 = os.environ.get("SHEET_QUAN_TRI_PAGE_ID", "")
if not F1 or not F2:
    raise SystemExit("Set SHEET_PAGE_TRAFFIC_ID and SHEET_QUAN_TRI_PAGE_ID env vars")
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "seed.json")

def values(sid, rng):
    p = subprocess.run([CLI, "sheets", "spreadsheets", "values", "get",
                        "--params", json.dumps({"spreadsheetId": sid, "range": rng})],
                       capture_output=True, text=True, timeout=120)
    if p.returncode != 0:
        raise SystemExit(f"read failed {rng}: {p.stderr[:200]}")
    return json.loads(p.stdout).get("values", [])

def norm(s):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFC", (s or "").strip().lower()))

def cell(r, i):
    return r[i].strip() if 0 <= i < len(r) and isinstance(r[i], str) else ""

def slug(name):
    s = unicodedata.normalize("NFD", name).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")

EMPLOYEES = ["Bảo Trâm","Thúy An","Hải Vy","Hoàng Khánh","Quỳnh Giao","Thanh Loan",
             "Mỹ Quyên","Quỳnh Mi","Xuân Quỳnh","Thảo Vy","Anh Phượng","Bích Ngọc",
             "Thanh Ngân","Kiều Trinh","Nhật Anh","Kiều Lê","Tuyết Ngân","Ngọc Trân",
             "Bích Thuân","Mỹ Nhàn","Nữ Nhất","Thùy Trang","Nhật Hoa","Mỹ Ly"]
F1_TABS = ["BM Vip 6113","BM Vip 3929","BM Vip 2457","BM Vip 1457","BM Vip 2110",
           "Erco","BM Vip 3583","THỦY LINH","STORAGE 3","NGÔ VĂN LINH","HOA MI",
           "LONG HOANG","KHO","KHO MỚI "]

# --- BM declared counts (tab BM) ---
bms = []
for r in values(F1, "BM!A:F")[1:]:
    if cell(r, 1):
        m = re.search(r"([\d.]+)", cell(r, 4))
        bms.append({"name": cell(r, 1), "bm_id": cell(r, 2),
                    "declared_pages": int(m.group(1).replace(".", "")) if m else None,
                    "status": cell(r, 5)})

# --- File 1 pages ---
pages = {}   # key: page_id or link_id or norm name
by_name = {}
for tab in F1_TABS:
    rows = values(F1, f"{tab}!A:M")
    if not rows: continue
    h = [norm(x) for x in rows[0]]
    def col(*ns):
        for n in ns:
            if n in h: return h.index(n)
        return -1
    c_link, c_id, c_name = col("link page", "link page fb"), col("id"), col("tên page")
    c_st, c_via, c_gan = col("tình trạng", "đang hoạt động"), col("via", "cột 7"), col("gán page", "user")
    c_holder = col("người nắm page", "cột 2")
    for r in rows[1:]:
        name = cell(r, c_name)
        if not name or not cell(r, 0).isdigit():
            continue
        link = cell(r, c_link)
        m = re.search(r"id=(\d+)", link)
        link_id = m.group(1) if m else ""
        page_id = cell(r, c_id) if cell(r, c_id).isdigit() else ""
        key = page_id or link_id or norm(name)
        if key in pages:
            continue
        rec = {"page_id": page_id, "link_id": link_id, "name": name, "link": link,
               "bm": tab.strip(), "via": cell(r, c_via), "holder": cell(r, c_holder),
               "assigned_to": cell(r, c_gan), "status": cell(r, c_st),
               "employee": "", "followers": None, "activity": "", "effectiveness": "",
               "country": "", "post_form": "", "post_method": "", "post_time": "",
               "state": "", "note": "", "received_date": "", "cap_fb": ""}
        pages[key] = rec
        by_name.setdefault(norm(name), []).append(rec)

# --- File 2 employee overlay ---
unmatched = []
for emp in EMPLOYEES:
    rows = values(F2, f"{emp}!A:O")
    if not rows: continue
    h = [norm(x) for x in rows[0]]
    def col2(n):
        return h.index(n) if n in h else -1
    c = {k: col2(v) for k, v in {
        "page": "page", "fol": "followers", "form": "hình thức đăng", "method": "cách đăng",
        "time": "khung giờ đăng", "eff": "hiệu quả", "act": "hoạt động", "ctry": "quốc gia",
        "state": "trạng thái", "note": "note", "recv": "ngày nhận", "cap": "cấp fb",
        "via": "via", "bm": "bm"}.items()}
    for r in rows[1:]:
        name = cell(r, c["page"])
        if not name:
            continue
        fol = re.sub(r"[^\d]", "", cell(r, c["fol"])) if c["fol"] >= 0 else ""
        overlay = {"employee": emp,
                   "followers": int(fol) if fol else None,
                   "activity": cell(r, c["act"]), "effectiveness": cell(r, c["eff"]),
                   "country": cell(r, c["ctry"]), "post_form": cell(r, c["form"]),
                   "post_method": cell(r, c["method"]), "post_time": cell(r, c["time"]),
                   "state": cell(r, c["state"]), "note": cell(r, c["note"])[:500],
                   "received_date": cell(r, c["recv"]) if re.match(r"\d{1,2}/\d{1,2}/\d{4}", cell(r, c["recv"])) else "",
                   "cap_fb": cell(r, c["cap"]) or ("ĐÃ CẤP" if "ĐÃ CẤP" in cell(r, c["recv"]).upper() else "")}
        # Page ID sometimes inside note
        m = re.search(r"Page ID\s*(\d{10,})", overlay["note"])
        rec = None
        if m and m.group(1) in pages:
            rec = pages[m.group(1)]
        elif norm(name) in by_name:
            rec = next((x for x in by_name[norm(name)] if not x["employee"]), by_name[norm(name)][0])
        if rec is None:
            rec = {"page_id": m.group(1) if m else "", "link_id": "", "name": name, "link": "",
                   "bm": cell(r, c["bm"]), "via": cell(r, c["via"]), "holder": "",
                   "assigned_to": "", "status": ""}
            key = rec["page_id"] or norm(name)
            pages[key] = rec
            by_name.setdefault(norm(name), []).append(rec)
            unmatched.append(name)
        if cell(r, c["via"]): rec["via"] = cell(r, c["via"])
        if cell(r, c["bm"]): rec["bm"] = cell(r, c["bm"])
        rec.update({k: v for k, v in overlay.items() if v not in ("", None)})

seed = {"employees": [{"name": e, "username": slug(e)} for e in EMPLOYEES],
        "bms": bms, "pages": list(pages.values())}
os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, "w") as fh:
    json.dump(seed, fh, ensure_ascii=False)
print(json.dumps({"pages": len(seed["pages"]), "employees": len(EMPLOYEES),
                  "bms": len(bms), "unmatched_employee_pages_added": len(unmatched),
                  "with_employee": sum(1 for p in seed["pages"] if p.get("employee")),
                  "with_page_id": sum(1 for p in seed["pages"] if p.get("page_id")),
                  "with_link_id": sum(1 for p in seed["pages"] if p.get("link_id"))},
                 ensure_ascii=False))
