/**
 * Test fixtures: small pictures as the image filters take them, each 16 by
 * 16 pixels (a black top quarter, a red or gray band in the third quarter,
 * white elsewhere), written by Pillow: baseline JPEGs (the CMYK one with
 * an Adobe marker of transform 0), JPEG 2000 files (the RGBA and
 * gray-with-alpha ones with channel definitions) and a codestream alone,
 * and the same picture in black and white as T.6 (Group 4) and T.4
 * one-dimensional (Group 3) fax data.
 */
import { PDFDocument, PDFName, PDFRawStream, type PDFDict } from 'pdf-lib';

const b64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

export const JPEG_GRAY = b64('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/wAALCAAQABABAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AD/hWX/UX/8AJb/7Oj/hWX/UX/8AJb/7OtT/AIQr/qIf+Qf/ALKj/hCv+oh/5B/+yr//2Q==');
export const JPEG_RGB = b64('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwA/4Vl/1F//ACW/+zo/4Vl/1F//ACW/+zrU/wCEK/6iH/kH/wCyo/4Qr/qIf+Qf/sqz5p/ynZ7HD/8AP38Gf//Z');
export const JPEG_CMYK = b64('/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwAQCwwODAoQDg0OEhEQExgoGhgWFhgxIyUdKDozPTw5Mzg3QEhcTkBEV0U3OFBtUVdfYmdoZz5NcXlwZHhcZWdj/8AAFAgAEAAQBEMRAE0RAFkRAEsRAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAA4EQwBNAFkASwAAPwA/4Vl/1F//ACW/+zo/4Vl/1F//ACW/+zo/4Vl/1F//ACW/+zr0Cj/hWX/UX/8AJb/7Oj/hWX/UX/8AJb/7Oj/hWX/UX/8AJb/7Oiu3+yf7f6VL/wAK4/6iv/kv/wDZVL/wrj/qK/8Akv8A/ZUUfZP9v9KP+Fcf9RX/AMl//sqP+Fcf9RX/AMl//sqK/9k=');
export const JP2_RGB = b64('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAEAAAABAAAwcHAAAAAAAPY29scgEAAAAAABAAAAFFanAyY/9P/1EALwAAAAAAEAAAABAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAwcBAQcBAQcBAf9SAAwAAAABAAQEBAAB/1wAEEBASEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAAAwQAB/5PAdBAHw+cCCcPnAgmvzAgEfqPtAgAB26PtAgAB26PtBgADtsdK0D+n4AwBxUM8p7On4AwBxUM8p7On4BgSjOaf93qt2JVy/d+n4CAQcfR0BdUisNasw6+Ohlw/p+AgEHH0dAXVIrDWrMOvjoZcP6PtEwAMeGJ6yxkTgqtRadatfCbSWi6Po+0TAAwaJ9CPiqXsQ2DE8aAVc8FwxT+j7RMADBon0I+KpexDYMTxoBVzwXDFP//Z');
export const JP2_GRAY = b64('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAEAAAABAAAQcHAAAAAAAPY29scgEAAAAAABEAAADHanAyY/9P/1EAKQAAAAAAEAAAABAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAQcBAf9SAAwAAAABAAQEBAAB/1wAEEBASEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAAASQAB/5PD5wIFp+AEBBun4AoDl0oYSKfgHhKAwU8sEE/RlwieYT+EYaPtFAAMGifQjTELA/1DsC7V7e4YvDtou//Z');
export const JP2_RGBA = b64('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAABPanAyaAAAABZpaGRyAAAAEAAAABAABAcHAAAAAAAPY29scgEAAAAAABAAAAAiY2RlZgAEAAAAAAABAAEAAAACAAIAAAADAAMAAQAAAAABbGpwMmP/T/9RADIAAAAAABAAAAAQAAAAAAAAAAAAAAAQAAAAEAAAAAAAAAAAAAQHAQEHAQEHAQEHAQH/UgAMAAAAAQAEBAQAAf9cABBAQEhIUEhIUEhIUEhIUP9kACUAAUNyZWF0ZWQgYnkgT3BlbkpQRUcgdmVyc2lvbiAyLjUuNP+QAAoAAAAAAOUAAf+TwHQQB8PnAgnD5wIJz7QIBF+vzAgEfqPtAgAB26PtAgAB28/ACAmno+0GAAO2x0rQP6fgDAHFQzyns6fgDAHFQzyns8/AFAI5NrFvp+AYEozmn/d6rdiVcv3fp+AgEHH0dAXVIrDWrMOvjoZcP6fgIBBx9HQF1SKw1qzDr46GXD/PwBwX2KqIKEQ/o+0TAAx4YnrLGROCq1Fp1q18JtJaLo+j7RMADBon0I+KpexDYMTxoBVzwXDFP6PtEwAMGifQj4ql7ENgxPGgFXPBcMU/z8AUIhoPKD//2Q==');
export const JP2_GRAY_ALPHA = b64('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAABDanAyaAAAABZpaGRyAAAAEAAAABAAAgcHAAAAAAAPY29scgEAAAAAABEAAAAWY2RlZgACAAAAAAABAAEAAQAAAAAA7mpwMmP/T/9RACwAAAAAABAAAAAQAAAAAAAAAAAAAAAQAAAAEAAAAAAAAAAAAAIHAQEHAQH/UgAMAAAAAQAEBAQAAf9cABBAQEhIUEhIUEhIUEhIUP9kACUAAUNyZWF0ZWQgYnkgT3BlbkpQRUcgdmVyc2lvbiAyLjUuNP+QAAoAAAAAAG0AAf+Tw+cCBc+0CARfp+AEBBvPwAgJp6fgCgOXShhIz8AUAjk2sW+n4B4SgMFPLBBP0ZcInmE/hGHPwBwX2KqIKEQ/o+0UAAwaJ9CNMQsD/UOwLtXt7hi8O2i7z8AUIhoPKD//2Q==');
export const J2K_RGB = b64('/0//UQAvAAAAAAAQAAAAEAAAAAAAAAAAAAAAEAAAABAAAAAAAAAAAAADBwEBBwEBBwEB/1IADAAAAAEABAQEAAH/XAAQQEBISFBISFBISFBISFD/ZAAlAAFDcmVhdGVkIGJ5IE9wZW5KUEVHIHZlcnNpb24gMi41LjT/kAAKAAAAAADBAAH/k8B0EAfD5wIJw+cCCa/MCAR+o+0CAAHbo+0CAAHbo+0GAAO2x0rQP6fgDAHFQzyns6fgDAHFQzyns6fgGBKM5p/3eq3YlXL936fgIBBx9HQF1SKw1qzDr46GXD+n4CAQcfR0BdUisNasw6+Ohlw/o+0TAAx4YnrLGROCq1Fp1q18JtJaLo+j7RMADBon0I+KpexDYMTxoBVzwXDFP6PtEwAMGifQj4ql7ENgxPGgFXPBcMU//9k=');
export const FAX_G4 = b64('8moL/moN+TUF/wAQAQ==');
export const FAX_G3 = b64('ABqABqABqABqABNQXABNQXABNQXABNQXABqABqABqABqABNQXABNQXABNQXABNQX');

/** A page whose content is `content`, with the XObject /Im: an image of `data` under `dict`. */
export async function codecImagePdf(data: Uint8Array, dict: Record<string, unknown>, content = 'q 200 0 0 200 100 100 cm /Im Do Q'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const image = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: 'XObject', Subtype: 'Image', Width: 16, Height: 16, ...dict } as never) as unknown as PDFDict, data,
  ));
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
  page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im: image } } as never));
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}

/** A page that draws an inline image: `dict` between BI and ID, then `data`. */
export async function codecInlinePdf(dict: string, data: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const content = Buffer.concat([Buffer.from(`q 200 0 0 200 100 100 cm BI ${dict} ID `, 'latin1'), data, Buffer.from('\nEI Q\n', 'latin1')]);
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(new Uint8Array(content))));
  page.node.set(PDFName.of('Resources'), doc.context.obj({}));
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}
