"""A deck for the pptx tests: a title slide, bullets with speaker notes, a table beside a chart,
then 25 appendix slides so a small budget pages."""

import sys

from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches

deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = "Quarterly review"
slide.placeholders[1].text = "Prepared for the board"

slide = deck.slides.add_slide(deck.slide_layouts[1])
slide.shapes.title.text = "Highlights"
frame = slide.placeholders[1].text_frame
frame.text = "Revenue grew 12% to $4.2M"
paragraph = frame.add_paragraph()
paragraph.text = "Churn fell to 3%"
paragraph.level = 1
slide.notes_slide.notes_text_frame.text = "Pause after the revenue figure."

slide = deck.slides.add_slide(deck.slide_layouts[5])
slide.shapes.title.text = "By region"
table = slide.shapes.add_table(3, 2, Inches(1), Inches(2), Inches(4), Inches(1.5)).table
for row, (region, revenue) in enumerate([("Region", "Revenue"), ("North", "$1.2M"), ("South", "$3.0M")]):
    table.cell(row, 0).text = region
    table.cell(row, 1).text = revenue
data = CategoryChartData()
data.categories = ["Q1", "Q2"]
data.add_series("Revenue", (3.1, 4.2))
slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(5), Inches(2), Inches(4), Inches(3), data)

for number in range(1, 26):
    slide = deck.slides.add_slide(deck.slide_layouts[1])
    slide.shapes.title.text = f"Appendix {number}"
    slide.placeholders[1].text = f"Supporting detail {number}: " + "figures by month and region. " * 3

deck.save(sys.argv[1])
