"""Generate owned readable PDFs; extraction is always the production worker."""
import sys
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4

target, mode = sys.argv[1:]
pdf = canvas.Canvas(target, pagesize=A4 if mode == "bounded" else (360, 240), invariant=1)
if mode == "bounded":
    pdf.setFont("Helvetica", 8)
    for index in range(65):
        text = f"Owned paragraph {index:02d}: The protocol measures bounded observations with explicit controls and uncertainty."
        pdf.drawString(30, 805-index*11, text)
    pdf.drawString(30, 70, "OWNED_BODY_BEYOND_4000")
    pdf.showPage()
    for table in range(1, 5):
        pdf.setFont("Helvetica", 12)
        pdf.drawString(40, 790, f"Owned Table {table}")
        left, bottom, width, height = 40, 570, 480, 160
        for column in range(5):
            x = left+column*width/4
            pdf.line(x, bottom, x, bottom+height)
        for row in range(5):
            y = bottom+row*height/4
            pdf.line(left, y, left+width, y)
        for row in range(4):
            for column, label in enumerate("ABCD"):
                text = label if row == 0 else f"T{table}R{row+1}{label}"
                pdf.drawString(left+column*width/4+10, bottom+height-(row+1)*height/4+15, text)
        pdf.showPage()
else:
    pdf.setFont("Helvetica", 14)
    pdf.drawString(25, 210, "Owned PDF preview")
    pdf.setFont("Helvetica", 10)
    pdf.drawString(25, 188, "A bounded visual fixture with two labeled observations.")
    for index, height in enumerate([55, 95]):
        pdf.setFillColorRGB(.2, .4+index*.15, .7)
        pdf.rect(50+index*110, 55, 65, height, fill=1)
        pdf.setFillColorRGB(0, 0, 0)
        pdf.drawString(50+index*110, 35, f"Observation {index+1}")
    pdf.showPage()
pdf.save()
