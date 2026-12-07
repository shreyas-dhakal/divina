import { inflateRawSync } from "node:zlib";
import { ConnectorError } from "../types.js";

const DOCUMENT = "word/document.xml";
const MAX_XML_BYTES = 16 * 1024 * 1024;
const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_DIRECTORY = 0x06054b50;

function badDocument(): ConnectorError {
  return new ConnectorError("invalid_response", "SharePoint returned an invalid or unsupported DOCX file");
}

function readDocument(archive: Buffer): Buffer {
  // The EOCD is 22 bytes plus up to 65,535 bytes of ZIP comment.
  let end = archive.length - 22;
  const first = Math.max(0, end - 0xffff);
  while (end >= first) {
    if (archive.readUInt32LE(end) === END_OF_DIRECTORY &&
        end + 22 + archive.readUInt16LE(end + 20) === archive.length) break;
    end -= 1;
  }
  if (end < first) throw badDocument();

  const count = archive.readUInt16LE(end + 10);
  const directorySize = archive.readUInt32LE(end + 12);
  const directoryStart = archive.readUInt32LE(end + 16);
  const directoryEnd = directoryStart + directorySize;
  if (count === 0xffff || directoryEnd > end || archive.readUInt32LE(end + 4) !== 0 ||
      archive.readUInt16LE(end + 8) !== count) throw badDocument();

  let offset = directoryStart;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset + 46 > directoryEnd || archive.readUInt32LE(offset) !== CENTRAL_HEADER) throw badDocument();
    const nameSize = archive.readUInt16LE(offset + 28);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameSize;
    const next = nameEnd + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
    if (next > directoryEnd) throw badDocument();
    if (archive.toString("utf8", nameStart, nameEnd) === DOCUMENT) {
      const flags = archive.readUInt16LE(offset + 8);
      const method = archive.readUInt16LE(offset + 10);
      const compressedSize = archive.readUInt32LE(offset + 20);
      const xmlSize = archive.readUInt32LE(offset + 24);
      const local = archive.readUInt32LE(offset + 42);
      if ((flags & 1) || (method !== 0 && method !== 8) || xmlSize > MAX_XML_BYTES ||
          local + 30 > directoryStart || archive.readUInt32LE(local) !== LOCAL_HEADER ||
          archive.readUInt16LE(local + 6) !== flags || archive.readUInt16LE(local + 8) !== method) throw badDocument();
      const localNameEnd = local + 30 + archive.readUInt16LE(local + 26);
      const start = localNameEnd + archive.readUInt16LE(local + 28);
      const finish = start + compressedSize;
      if (finish > directoryStart || archive.toString("utf8", local + 30, localNameEnd) !== DOCUMENT) {
        throw badDocument();
      }
      const bytes = archive.subarray(start, finish);
      const xml = method === 0 ? bytes : inflateRawSync(bytes, { maxOutputLength: MAX_XML_BYTES });
      if (xml.length !== xmlSize) throw badDocument();
      return xml;
    }
    offset = next;
  }
  throw badDocument();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code: string) => {
    if (!code.startsWith("#")) return ENTITIES[code] ?? entity;
    const point = code.startsWith("#x") ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
      ? String.fromCodePoint(point)
      : "\uFFFD";
  });
}

export function docxText(archive: Buffer): string {
  try {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(readDocument(archive));
    const parts: string[] = [];
    // Read ordinary WordprocessingML w:t text and the explicit layout markers in document.xml.
    // The matcher never processes declarations or resolves external entities.
    const tokens = /<!--[\s\S]*?-->|<w:t(?:\s+[^>]*)?>([^<]*)<\/w:t\s*>|<w:(tab|br|cr)\b[^>]*\/>|<\/w:p\s*>/g;
    for (const match of xml.matchAll(tokens)) {
      if (match[0].startsWith("<!--")) continue;
      if (match[1] !== undefined) parts.push(decodeEntities(match[1]));
      else parts.push(match[2] === "tab" ? "\t" : "\n");
    }
    return parts.join("").replace(/\n$/, "");
  } catch {
    throw badDocument();
  }
}
