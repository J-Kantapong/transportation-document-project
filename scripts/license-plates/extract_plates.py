#!/usr/bin/env python3
"""Extract plates from LicensePlateList.pdf -> plates.csv, then search numbers.
Usage: extract_plates.py <pdf> <out.csv> [numbers...]"""
import csv, re, subprocess, sys, statistics

pdf, out = sys.argv[1], sys.argv[2]
targets = sys.argv[3:] or ["56", "59", "95", "159"]
npages = int(re.search(r"Pages:\s+(\d+)", subprocess.check_output(["pdfinfo", pdf], text=True)).group(1))
PRICE = re.compile(r"^\d{1,3}(,\d{3})+$")
INT = re.compile(r"^\d+$")
CAR = re.compile(r"^(\S*[฀-๿]+)\s+(\d+)$")      # e.g. "2ขก 56"
MOTO = re.compile(r"^\d?[฀-๿]+$")               # e.g. "1ขพ", "ยยย"
rows = []
for p in range(1, npages + 1):
    txt = subprocess.check_output(["pdftotext", "-raw", "-f", str(p), "-l", str(p), pdf, "-"], text=True)
    lines = [l.strip() for l in txt.splitlines() if l.strip()]
    cat = next((l for l in lines if l.startswith("ทะเบียนรถ")), "")
    body = [l for l in lines if l != cat and not l.startswith("อัพเดท")]
    i = 0
    while i < len(body):
        l = body[i]
        m = CAR.match(l)
        if m and i + 2 < len(body) and not PRICE.match(body[i+1]):
            # province then price (skip stray sum digits)
            j = i + 2
            while j < len(body) and not PRICE.match(body[j]) and INT.match(body[j]): j += 1
            if j < len(body) and PRICE.match(body[j]):
                rows.append((cat, l, m.group(2), body[j].replace(",", ""), p, body[i+1])); i = j + 1; continue
        if MOTO.match(l) and i + 3 < len(body) and not INT.match(body[i+1]):
            j = i + 2
            nums = []
            while j < len(body) and len(nums) < 2:
                if PRICE.match(body[j]) or INT.match(body[j]): nums.append(body[j]); j += 1
                else: break
            # number = first non-comma int; price = comma value (or last)
            price = next((n for n in nums if PRICE.match(n)), None)
            num = next((n for n in nums if INT.match(n)), None)
            if price and num:
                rows.append((cat, f"{l} {num}", num, price.replace(",", ""), p, body[i+1])); i = j; continue
        i += 1

with open(out, "w", newline="", encoding="utf-8-sig") as f:
    w = csv.writer(f); w.writerow(["หมวดหมู่", "ทะเบียนเต็ม", "เลข", "ราคาเต็ม", "หน้า", "จังหวัด"])
    for r in rows: w.writerow(r)
print(f"rows={len(rows)} pages={npages}")
hits = {}
for t in targets:
    hits[t] = [r for r in rows if r[2] == t]
    print(f"\n== เลข {t} ({len(hits[t])} ป้าย) ==")
    if not hits[t]: print("ไม่พบ")
    for r in sorted(hits[t], key=lambda r: int(r[3])):
        print(f"{r[1]} | {r[0]} | หน้า {r[4]} | {int(r[3]):,}")
print("\nเลข | จำนวน | ต่ำสุด | สูงสุด | เฉลี่ย")
for t, h in hits.items():
    if h:
        ps = [int(r[3]) for r in h]
        print(f"{t} | {len(h)} | {min(ps):,} | {max(ps):,} | {statistics.mean(ps):,.2f}")
    else: print(f"{t} | 0 | - | - | -")
print("\n5 ป้ายถูกสุด")
for r in sorted([r for h in hits.values() for r in h], key=lambda r: int(r[3]))[:5]:
    print(f"{r[1]} | {r[0]} | หน้า {r[4]} | {int(r[3]):,}")
