/**
 * Test fixture: a PDF written byte for byte from object bodies (numbered
 * from 1, in order), with its cross-reference table computed, for spellings
 * pdf-lib would never write itself.
 */
export function rawPdf(objects: Array<string | { dict: string; data: string | Uint8Array }>, rootRef = '1 0 R'): Uint8Array {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = chunks[0]!.length;
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(pos);
    let body: Buffer;
    if (typeof o === 'string') {
      body = Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1');
    } else {
      const data = typeof o.data === 'string' ? Buffer.from(o.data, 'latin1') : Buffer.from(o.data);
      body = Buffer.concat([
        Buffer.from(`${i + 1} 0 obj\n<< ${o.dict} /Length ${data.length} >>\nstream\n`, 'latin1'),
        data,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]);
    }
    chunks.push(body);
    pos += body.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (const off of offsets) xref.push(`${String(off).padStart(10, '0')} 00000 n \n`);
  xref.push(`trailer\n<< /Size ${objects.length + 1} /Root ${rootRef} >>\nstartxref\n${pos}\n%%EOF\n`);
  chunks.push(Buffer.from(xref.join(''), 'latin1'));
  return new Uint8Array(Buffer.concat(chunks));
}
