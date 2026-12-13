"""Two workbooks for the xlsx tests, written into the directory given.

orders.xlsx: as Excel saves one, every formula with its cached value (XlsxWriter writes both). Orders
has 2,000 order rows; Summary sums them with SUMIF and carries a note; Notes holds text with a pipe,
a line break and a 600-character cell; Lookup is hidden.
model.xlsx: as openpyxl saves one, formulas with no cached value.
"""

import sys
from datetime import date, timedelta
from pathlib import Path

import xlsxwriter
from openpyxl import Workbook

REGIONS = ["North", "South", "East", "West"]
PRODUCTS = ["Widget", "Gadget", "Sprocket", "Gizmo", "Doohickey"]

out = Path(sys.argv[1])
book = xlsxwriter.Workbook(str(out / "orders.xlsx"))
dated = book.add_format({"num_format": "yyyy-mm-dd"})
orders = book.add_worksheet("Orders")
orders.write_row(0, 0, ["Order ID", "Date", "Region", "Product", "Units", "Unit price", "Total"])
units_by_region = dict.fromkeys(REGIONS, 0)
for i in range(1, 2001):
    region, units, price = REGIONS[i % 4], i % 50 + 1, round(2 + (i * 37 % 8800) / 100, 2)
    units_by_region[region] += units
    orders.write_string(i, 0, f"ORD-{10000 + i}")
    orders.write_datetime(i, 1, date(2026, 1, 1) + timedelta(days=i % 300), dated)
    orders.write_row(i, 2, [region, PRODUCTS[i % 5], units, price])
    orders.write_formula(i, 6, f"=E{i + 1}*F{i + 1}", None, round(units * price, 2))
summary = book.add_worksheet("Summary")
summary.write_row(0, 0, ["Region", "Total units"])
for row, region in enumerate(REGIONS, 1):
    summary.write_string(row, 0, region)
    summary.write_formula(row, 1, f"=SUMIF(Orders!C:C,A{row + 1},Orders!E:E)", None, units_by_region[region])
summary.write_comment("B2", "Check against the ERP export", {"author": "Finance"})
notes = book.add_worksheet("Notes")
notes.write_string(0, 0, "Prices exclude tax | duty")
notes.write_string(1, 0, "Source: ERP export\nRefreshed monthly")
notes.write_string(2, 0, "Long note " + "x" * 590)
lookup = book.add_worksheet("Lookup")
lookup.write_row(0, 0, ["Code", "Region"])
lookup.hide()
book.close()

model = Workbook()
sheet = model.active
sheet.title = "Model"
sheet.append(["Growth", 0.05])
sheet.append(["Revenue", 1000])
sheet.append(["Next year", "=B2*(1+B1)"])
model.save(out / "model.xlsx")
