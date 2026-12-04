# Office documents and PDFs

Use this when the user asks for a deliverable file: a Word document, a workbook, a
slide deck, or a PDF report. The sandbox has the libraries and no network, so build
the file with a script and hand back the file.

| Want | Library | Import |
| --- | --- | --- |
| `.docx` | python-docx | `from docx import Document` |
| `.xlsx` | openpyxl | `from openpyxl import Workbook` |
| `.pptx` | python-pptx | `from pptx import Presentation` |
| `.pdf` | reportlab | `from reportlab.pdfgen import canvas` |
| images | pillow | `from PIL import Image` |

## The workflow

1. `write_file` a script in the workspace, e.g. `build_report.py`.
2. `run_command` `python3 build_report.py`.
3. Verify: the file exists and is not empty (`os.path.getsize`), and read back a
   little of it (a paragraph, a cell, a page count). Do not print the whole file.
4. Tell the user the file name. Files under `/workspace` with these extensions are
   delivered to the conversation automatically, up to 2 MB each — keep documents
   lean and embed images at a sensible resolution.

Do not paste the script's output as the deliverable, and do not claim the file
exists before the script ran successfully.

## Word

```python
from docx import Document
from docx.shared import Pt

doc = Document()
doc.add_heading("季度报告", level=1)
para = doc.add_paragraph("正文第一段。")
para.runs[0].font.size = Pt(11)
table = doc.add_table(rows=1, cols=3)
table.style = "Table Grid"
for cell, text in zip(table.rows[0].cells, ["项目", "金额", "占比"]):
    cell.text = text
doc.save("report.docx")
```

## Workbook

```python
from openpyxl import Workbook
from openpyxl.styles import Font

wb = Workbook()
ws = wb.active
ws.title = "汇总"
ws.append(["项目", "金额"])
ws["A1"].font = Font(bold=True)
for row in [("A", 1200), ("B", 800)]:
    ws.append(row)
wb.save("summary.xlsx")
```

Keep numbers as numbers, not strings, or the reader cannot sum the column.

## Slides

```python
from pptx import Presentation
from pptx.util import Inches, Pt

deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[1])
slide.shapes.title.text = "标题"
slide.placeholders[1].text = "第一条要点"
box = slide.shapes.add_textbox(Inches(1), Inches(1.5), Inches(4), Inches(1))
box.text_frame.text = "补充说明"
box.text_frame.paragraphs[0].font.size = Pt(18)
deck.save("deck.pptx")
```

## PDF with Chinese text

`reportlab`'s built-in CID fonts cover Chinese without shipping a font file. Use
them for any non-ASCII text; the default Helvetica renders empty boxes.

```python
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen import canvas

pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
c = canvas.Canvas("report.pdf")
c.setFont("STSong-Light", 12)
c.drawString(72, 780, "第一段中文正文")
c.showPage()
c.save()
```

For multi-page layouts, use `platypus` (`SimpleDocTemplate`, `Paragraph`,
`Table`) with the same registered font in a `ParagraphStyle`; text drawn with
`drawString` does not wrap.

## Pitfalls

- **Chinese in matplotlib** renders as empty squares: the image has no CJK font.
  Either label charts in English, or draw the Chinese text with reportlab.
- A `.docx` is a zip, not text — never build it by writing XML with `write_file`.
- `Presentation()` starts empty of content slides; `slide_layouts[1]` is
  "Title and Content", `[6]` is blank.
- Large images inflate every format; resize with pillow before embedding.
