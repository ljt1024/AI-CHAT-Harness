# Data analysis and charts

Use this when the user hands over a table — CSV, XLSX, or pasted rows — and asks
what is in it, or asks for a chart. Everything runs offline: pandas reads the file
from the workspace, matplotlib draws it, and the PNG is delivered to the
conversation.

## Workflow

1. Find the file (`glob`, or `ls` through `run_command`) and inspect it before
   analysing: `pandas.read_csv(..., nrows=5)`, column dtypes, row count.
2. State the shape and the unit of each column you use. A chart of the wrong column
   is worse than no chart.
3. Compute with pandas, then draw with matplotlib. Save figures into `/workspace`.
4. Verify the numbers you report: print the aggregates you are about to describe,
   and make sure the sum/total in the text matches the printed value.
5. Verify the file: it exists, is nonempty, and is a reasonable size. Up to 6 PNG
   images per run are delivered; anything beyond that is dropped.

## Reading

```python
import pandas as pd

df = pd.read_csv("sales.csv")                   # csv, utf-8 by default
df = pd.read_csv("sales.csv", encoding="gbk")   # mainland Excel exports
df = pd.read_excel("sales.xlsx", sheet_name=0)  # needs openpyxl, installed
print(df.shape, df.dtypes.to_dict())
print(df.head())
```

Messy tables: `pd.to_numeric(errors="coerce")` for numbers stored as text,
`pd.to_datetime` for dates, `df.dropna(subset=[...])` before aggregating —
and say in the answer how many rows were dropped.

## Drawing

Headless, so select the Agg backend before importing pyplot, and use a font size
that survives being scaled down in the chat.

```python
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

fig, ax = plt.subplots(figsize=(7, 4), dpi=150)
ax.bar(totals.index, totals.values, color="#4f7cff")
ax.set_title("Revenue by month")
ax.set_ylabel("CNY")
ax.grid(axis="y", alpha=.3)
fig.tight_layout()
fig.savefig("revenue.png")
```

Rules that keep the PNG readable:

- `figsize` 6–8 inches wide, `dpi` 150; `tight_layout()` before saving.
- Label axes with units. A bare "value" axis is unreadable a week later.
- One message per chart. Two y-axes on one plot usually hide the point.
- Sort categories by value unless the order is temporal.

## Chinese labels

The image has no CJK font, so Chinese text renders as empty boxes. Label the chart
in English, or draw the Chinese title with reportlab when you are producing a PDF
report as well. Do not silently ship a chart whose title is boxes.

## Pitfalls

- Do not invent data to make a chart look complete. If a column is mostly empty,
  say so.
- Percentages: compute from the same denominator you state.
- A "total" row inside the data will be counted twice if you sum the column.
- `read_excel` needs the engine — `openpyxl` is installed; `.xls` (old format) is
  not supported, ask for `.xlsx` or CSV.
