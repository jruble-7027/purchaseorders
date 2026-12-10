import { app, isFirebaseConfigured, firebaseConfig } from '../config/firebase';
import { getAI, getGenerativeModel, GoogleAIBackend, Schema } from 'firebase/ai';

const GEMINI_MODEL = 'gemini-3.5-flash-lite';

const INVOICE_OCR_PROMPT = `You are an expert school Business Office Accounts Payable assistant.
Analyze the attached invoice or receipt document (PDF or image) and extract the key billing fields accurately.
Return ONLY valid JSON with these exact keys:
{
  "vendor_name": string,
  "vendor_address": string,
  "invoice_number": string,
  "customer_account_number": string,
  "invoice_date": "YYYY-MM-DD",
  "due_date": "YYYY-MM-DD",
  "subtotal_amount": number,
  "tax_amount": number,
  "shipping_handling_amount": number,
  "total_amount": number,
  "notes_summary": string,
  "line_items": [{ "description": string, "qty": number, "amount": number }]
}
For dates, always format as YYYY-MM-DD (if year is 2 digits, assume 20xx; if missing, leave empty string).
For amounts, return plain numbers without currency symbols or commas (e.g. 4564.12).
For vendor_name, return the clean business/vendor name (e.g. "Turnitin, LLC" or "Smarter Systems").
For vendor_address, return the remit-to or mailing address if visible on the invoice.
For line_items, extract each product/service line item with its description, quantity (default 1), and line amount.`;

/**
 * Converts a File object to a base64 string (without data URL prefix)
 */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = (err) => reject(err);
    reader.readAsDataURL(file);
  });
}

/**
 * Normalizes extracted OCR payload into consistent PO/Invoice fields
 */
function normalizeOcrResult(raw = {}) {
  const cleanDate = (val) => {
    if (!val) return '';
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10);
    }
    return '';
  };

  const cleanNum = (val) => {
    if (val === null || val === undefined || val === '') return 0;
    const n = Number(String(val).replace(/[^0-9.-]/g, ''));
    return isNaN(n) ? 0 : n;
  };

  const lineItems = Array.isArray(raw.line_items)
    ? raw.line_items
        .filter((it) => it && (it.description || it.amount))
        .map((it, idx) => ({
          id: `ocr_item_${Date.now()}_${idx}`,
          description: String(it.description || 'Invoice Item').trim(),
          qty: cleanNum(it.qty) || 1,
          amount: cleanNum(it.amount)
        }))
    : [];

  return {
    vendor_name: String(raw.vendor_name || '').trim(),
    vendor_address: String(raw.vendor_address || '').trim(),
    invoice_number: String(raw.invoice_number || '').trim(),
    customer_account_number: String(raw.customer_account_number || '').trim(),
    invoice_date: cleanDate(raw.invoice_date),
    due_date: cleanDate(raw.due_date),
    subtotal_amount: cleanNum(raw.subtotal_amount),
    tax_amount: cleanNum(raw.tax_amount),
    shipping_handling_amount: cleanNum(raw.shipping_handling_amount),
    total_amount: cleanNum(raw.total_amount),
    notes_summary: String(raw.notes_summary || '').trim(),
    line_items: lineItems
  };
}

/**
 * Extracts invoice fields using Gemini 3.5 Flash Lite Multimodal REST API
 * (with automatic fallback to Firebase AI Logic if needed).
 */
export async function extractInvoiceFieldsWithGemini(file) {
  if (!file) throw new Error('No file provided for OCR.');

  const supportedMime =
    file.type ||
    (file.name.toLowerCase().endsWith('.pdf')
      ? 'application/pdf'
      : file.name.toLowerCase().endsWith('.png')
      ? 'image/png'
      : 'image/jpeg');

  const base64Data = await fileToBase64(file);

  // 1. Primary path: Direct Gemini REST API using custom key or dedicated VITE_GEMINI_API_KEY
  const candidateKeys = [
    localStorage.getItem('wca_gemini_api_key'),
    import.meta.env.VITE_GEMINI_API_KEY,
    import.meta.env.VITE_FIREBASE_API_KEY,
    firebaseConfig?.apiKey
  ].filter(Boolean);

  let lastError = null;
  for (const apiKey of candidateKeys) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: INVOICE_OCR_PROMPT },
                { inline_data: { mime_type: supportedMime, data: base64Data } }
              ]
            }
          ],
          generationConfig: {
            responseMimeType: 'application/json'
          }
        })
      });

      if (!resp.ok) {
        const errBody = await resp.text();
        lastError = new Error(`Gemini API (${resp.status}): ${errBody.slice(0, 180)}`);
        continue;
      }

      const json = await resp.json();
      const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const parsed = JSON.parse(rawText);
      return normalizeOcrResult(parsed);
    } catch (err) {
      lastError = err;
    }
  }

  // 2. Secondary fallback: Firebase AI Logic (GoogleAIBackend)
  if (isFirebaseConfigured && app) {
    try {
      const ai = getAI(app, { backend: new GoogleAIBackend() });

      const invoiceSchema = Schema.object({
        properties: {
          vendor_name: Schema.string({ nullable: true }),
          vendor_address: Schema.string({ nullable: true }),
          invoice_number: Schema.string({ nullable: true }),
          customer_account_number: Schema.string({ nullable: true }),
          invoice_date: Schema.string({ nullable: true }),
          due_date: Schema.string({ nullable: true }),
          subtotal_amount: Schema.number({ nullable: true }),
          tax_amount: Schema.number({ nullable: true }),
          shipping_handling_amount: Schema.number({ nullable: true }),
          total_amount: Schema.number({ nullable: true }),
          notes_summary: Schema.string({ nullable: true }),
          line_items: Schema.array({
            items: Schema.object({
              properties: {
                description: Schema.string(),
                qty: Schema.number({ nullable: true }),
                amount: Schema.number({ nullable: true })
              }
            }),
            nullable: true
          })
        }
      });

      const model = getGenerativeModel(ai, {
        model: GEMINI_MODEL,
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: invoiceSchema
        }
      });

      const result = await model.generateContent([
        INVOICE_OCR_PROMPT,
        {
          inlineData: {
            mimeType: supportedMime,
            data: base64Data
          }
        }
      ]);

      const text = result.response.text();
      const parsed = JSON.parse(text);
      return normalizeOcrResult(parsed);
    } catch (aiErr) {
      console.warn('[InvoiceOCR] Firebase AI Logic call failed:', aiErr);
      lastError = lastError || aiErr;
    }
  }

  throw lastError || new Error('Could not parse invoice automatically. Please enter fields manually.');
}
