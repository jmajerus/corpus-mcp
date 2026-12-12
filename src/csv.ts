/**
 * CSV (RFC 4180: quoted fields may hold commas, line breaks and doubled quotes), read a piece at a time, so
 * a file of a hundred megabytes never has to be in memory whole.
 */
export class CsvReader {
  private row: string[] = [];
  private field = "";
  private quoted = false;
  /** In a quoted field, a quote that ends it unless the next character is another quote. */
  private quote = false;
  /** A carriage return that ended a piece: dropped if a line feed follows. */
  private cr = false;
  private started = false;

  /** The rows that end in this piece of text. */
  push(text: string): string[][] {
    const rows: string[][] = [];
    let s = text;
    if (!this.started && s) {
      this.started = true;
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    }
    if (this.cr) {
      this.cr = false;
      if (s[0] !== "\n") this.field += "\r";
    }
    const special = /[,\r\n"]/g;
    let i = 0;
    while (i < s.length) {
      if (this.quoted) {
        if (this.quote) {
          this.quote = false;
          if (s[i] === '"') { this.field += '"'; i++; continue; }
          this.quoted = false;
          continue;
        }
        const q = s.indexOf('"', i);
        if (q < 0) { this.field += s.slice(i); break; }
        this.field += s.slice(i, q);
        this.quote = true;
        i = q + 1;
        continue;
      }
      special.lastIndex = i;
      const m = special.exec(s);
      if (!m) { this.field += s.slice(i); break; }
      this.field += s.slice(i, m.index);
      i = m.index + 1;
      const ch = m[0];
      if (ch === ",") { this.row.push(this.field); this.field = ""; }
      else if (ch === "\n") this.endRow(rows);
      else if (ch === '"') {
        if (this.field === "") this.quoted = true;
        else this.field += '"';
      } else if (i === s.length) this.cr = true;
      else if (s[i] !== "\n") this.field += "\r";
    }
    return rows;
  }

  /** The last row, when the text doesn't end with a line break. */
  end(): string[][] {
    const rows: string[][] = [];
    if (this.cr) { this.cr = false; this.field += "\r"; }
    this.quote = false;
    this.quoted = false;
    if (this.field !== "" || this.row.length) this.endRow(rows);
    return rows;
  }

  private endRow(rows: string[][]): void {
    this.row.push(this.field);
    this.field = "";
    if (this.row.length > 1 || this.row[0] !== "") rows.push(this.row);
    this.row = [];
  }
}

/** The rows of a CSV file. */
export function parseCsv(text: string): string[][] {
  const reader = new CsvReader();
  return [...reader.push(text), ...reader.end()];
}
