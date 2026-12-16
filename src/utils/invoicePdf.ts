import { SubscriptionInvoiceRecord } from '../services/authApi';

function formatInrPlain(paise: number): string {
  const safe = Number.isFinite(paise) ? Math.round(paise) : 0;
  const neg = safe < 0 ? '-' : '';
  const abs = Math.abs(safe);
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  const formatted = rupees.toLocaleString('en-IN');
  return `${neg}INR ${formatted}.${String(rem).padStart(2, '0')}`;
}

function escapePdfText(raw: string): string {
  return String(raw || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text: string, maxChars: number): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxChars) {
      current += ` ${w}`;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Generates a standards-compliant PDF 1.4 binary Uint8Array from an immutable
 * AtomSI Subscription Invoice snapshot (zero external dependencies).
 */
export function buildSubscriptionInvoicePdfBytes(invoice: SubscriptionInvoiceRecord): Uint8Array {
  const cmds: string[] = [];
  let y = 795;

  const drawText = (x: number, yPos: number, text: string, size = 10, bold = false) => {
    const font = bold ? 'F2' : 'F1';
    cmds.push(`BT /${font} ${size} Tf ${x} ${yPos} Td (${escapePdfText(text)}) Tj ET`);
  };

  const drawLine = (x1: number, y1: number, x2: number, y2: number, width = 0.6) => {
    cmds.push(`${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  };

  const supplier = invoice.supplierSnapshot || {};
  const customer = invoice.customerSnapshot || {};

  // Header
  drawText(45, y, String(supplier.brandName || 'AtomSI'), 18, true);
  drawText(400, y, invoice.gstEnabled ? 'TAX INVOICE' : 'SUBSCRIPTION INVOICE', 14, true);
  y -= 18;
  drawText(45, y, String(supplier.legalName || 'AtomSI Platform'), 10, true);
  drawText(400, y, `Invoice No: ${invoice.invoiceNumber}`, 10, true);
  y -= 14;
  if (supplier.address) {
    for (const line of wrapText(String(supplier.address), 52)) {
      drawText(45, y, line, 9);
      y -= 12;
    }
  }
  drawText(45, y, `State: ${supplier.state || 'N/A'}${supplier.gstin ? ` | GSTIN: ${supplier.gstin}` : ''}${supplier.pan ? ` | PAN: ${supplier.pan}` : ''}`, 9);
  drawText(400, y + 12, `Invoice Date: ${invoice.issueDate}`, 9);
  drawText(400, y, `Due Date: ${invoice.dueDate}`, 9);
  y -= 12;
  drawText(45, y, `Email: ${supplier.email || '-'} | Phone: ${supplier.phone || '-'}`, 9);
  drawText(400, y, `Status: ${invoice.status}`, 9, true);
  y -= 14;
  drawLine(45, y, 550, y, 1);
  y -= 18;

  // Bill To
  drawText(45, y, 'BILL TO', 10, true);
  drawText(340, y, 'SUBSCRIPTION DETAILS', 10, true);
  y -= 14;
  drawText(45, y, String(customer.legalName || invoice.companyName || invoice.companyId), 10, true);
  drawText(340, y, `Company Code: ${invoice.companyId}`, 9);
  y -= 13;
  drawText(45, y, `Contact: ${customer.billingContactName || '-'} (${customer.billingEmail || '-'})`, 9);
  drawText(340, y, `Invoice Type: ${invoice.invoiceType}`, 9);
  y -= 13;
  const custAddr = [customer.address, customer.city, customer.state, customer.pincode].filter(Boolean).join(', ');
  if (custAddr) {
    drawText(45, y, custAddr.slice(0, 58), 9);
  }
  drawText(340, y, `Billing Cycle: ${invoice.billingCycle === 'annual' ? 'Annual' : 'Monthly'}`, 9);
  y -= 13;
  drawText(45, y, `State: ${customer.state || 'N/A'}${customer.gstin ? ` | GSTIN: ${customer.gstin}` : ''}`, 9);
  drawText(340, y, `Period: ${invoice.billingPeriodStart} to ${invoice.billingPeriodEnd}`, 9);
  y -= 18;

  // Table header
  drawLine(45, y, 550, y, 0.8);
  y -= 14;
  drawText(48, y, 'Description', 10, true);
  drawText(310, y, 'Period', 10, true);
  drawText(445, y, 'Amount (INR)', 10, true);
  y -= 6;
  drawLine(45, y, 550, y, 0.8);
  y -= 16;

  // Line Item
  const desc = `${invoice.packageTierLabel || invoice.packageTier} - ${invoice.editionLabel || invoice.edition}`;
  drawText(48, y, desc, 10, true);
  drawText(310, y, `${invoice.billingPeriodStart} - ${invoice.billingPeriodEnd}`, 9);
  drawText(445, y, formatInrPlain(invoice.subtotalPaise), 10);
  y -= 13;
  drawText(48, y, `Employee Limit: ${invoice.maxEmployeeLimit ?? 'Custom'} | Cycle: ${invoice.billingCycle}`, 9);
  y -= 16;
  drawLine(45, y, 550, y, 0.5);
  y -= 16;

  // Totals breakdown
  const pushSummaryRow = (label: string, val: string, bold = false) => {
    drawText(300, y, label, bold ? 11 : 10, bold);
    drawText(445, y, val, bold ? 11 : 10, bold);
    y -= 15;
  };

  pushSummaryRow('Subtotal:', formatInrPlain(invoice.subtotalPaise));
  if (invoice.discountPaise > 0) {
    pushSummaryRow(`Annual Discount (${invoice.discountPercent}%):`, `-${formatInrPlain(invoice.discountPaise)}`);
  }
  pushSummaryRow('Taxable Amount:', formatInrPlain(invoice.taxableAmountPaise));
  if (invoice.gstEnabled) {
    if (invoice.gstType === 'CGST_SGST') {
      const halfRate = (invoice.gstRatePercent || 0) / 2;
      pushSummaryRow(`CGST (${halfRate}%):`, formatInrPlain(invoice.cgstPaise));
      pushSummaryRow(`SGST (${halfRate}%):`, formatInrPlain(invoice.sgstPaise));
    } else if (invoice.gstType === 'IGST') {
      pushSummaryRow(`IGST (${invoice.gstRatePercent}%):`, formatInrPlain(invoice.igstPaise));
    }
  } else {
    pushSummaryRow('GST (Not Applicable):', formatInrPlain(0));
  }
  drawLine(295, y + 6, 550, y + 6, 1);
  y -= 4;
  pushSummaryRow('TOTAL PAYABLE:', formatInrPlain(invoice.totalPayablePaise), true);
  y -= 12;

  // Payment instructions or verification details
  drawLine(45, y, 550, y, 0.5);
  y -= 16;
  if (invoice.paymentVerification) {
    drawText(45, y, 'PAYMENT RECEIPT DETAILS', 10, true);
    y -= 14;
    drawText(
      45,
      y,
      `Paid via ${invoice.paymentVerification.paymentMode} | Ref: ${invoice.paymentVerification.transactionReference} | Date: ${invoice.paymentVerification.paymentDate}`,
      9
    );
    y -= 13;
    drawText(45, y, `Verified Amount: ${formatInrPlain(invoice.paymentVerification.amountPaidPaise)}`, 9, true);
    y -= 16;
  } else {
    drawText(45, y, 'PAYMENT INSTRUCTIONS (FULL PAYMENT ONLY)', 10, true);
    y -= 14;
    if (supplier.bankDetails) {
      for (const line of wrapText(`Bank: ${supplier.bankDetails}`, 88)) {
        drawText(45, y, line, 9);
        y -= 12;
      }
    }
    if (supplier.upiId) {
      drawText(45, y, `UPI ID: ${supplier.upiId}`, 9);
      y -= 13;
    }
    drawText(45, y, 'Please submit full payment proof and transaction reference in the AtomSI Billing Portal.', 9);
    y -= 16;
  }

  drawText(45, 52, 'This is a system-generated immutable invoice from AtomSI HRMS Billing.', 8);

  const stream = cmds.join('\n');
  const objects: string[] = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  objects.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj');
  objects.push(
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>\nendobj'
  );
  objects.push(`4 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj`);
  objects.push('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj');
  objects.push('6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj');

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += `${obj}\n`;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;

  const encoder = new TextEncoder();
  return encoder.encode(pdf);
}

export function downloadSubscriptionInvoicePdf(invoice: SubscriptionInvoiceRecord): void {
  const bytes = buildSubscriptionInvoicePdfBytes(invoice);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const safeNum = String(invoice.invoiceNumber || invoice.invoiceId).replace(/[^A-Za-z0-9_-]/g, '_');
  const a = document.createElement('a');
  a.href = url;
  a.download = `Invoice_${safeNum}.pdf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
