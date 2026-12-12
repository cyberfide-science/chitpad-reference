// usage: node mutate.mjs <file> <old text> <new text>   (exactly one match, or exit 3)
import { readFileSync, writeFileSync } from 'node:fs';
const [file, from, to] = process.argv.slice(2);
if (file === undefined || from === undefined || to === undefined) {
  console.error('usage: node mutate.mjs <file> <old text> <new text>');
  process.exit(2);
}
const crlf = readFileSync(file, 'utf8').includes('\r\n');
const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const matches = text.split(from).length - 1;
console.log(`mutate: file=${file} matches=${matches}`);
console.log(`mutate: replace ${JSON.stringify(from)}`);
console.log(`mutate: with    ${JSON.stringify(to)}`);
if (matches !== 1) process.exit(3);
const out = text.replace(from, () => to);
writeFileSync(file, crlf ? out.replace(/\n/g, '\r\n') : out);
