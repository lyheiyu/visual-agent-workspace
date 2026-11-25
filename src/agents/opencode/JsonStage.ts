import { applyJsonEdits, JsonEdit, validateJsonCandidate } from '../../analysis/jsonEditing';

/** Session-owned candidates. This class deliberately has no filesystem writer. */
export class JsonStage {
  get active(): boolean { return this.files.size > 0; }
  get paths(): string[] { return [...this.files.keys()]; }
  private readonly files = new Map<string, { original: string; candidate: string; batches: number }>();

  read(file: string, disk: string): string { return this.files.get(file)?.candidate ?? disk; }

  edit(file: string, disk: string, edits: JsonEdit[]): { errors: string[]; text?: string } {
    const old = this.files.get(file);
    if (old && old.original !== disk) return { errors: ['File changed outside staging. Candidate retained; discard and re-read the current file before restaging.'] };
    const original = old?.original ?? disk;
    const result = applyJsonEdits(old?.candidate ?? disk, edits);
    if (!result.text) return result;
    const errors = validateJsonCandidate(file, original, result.text);
    if (errors.length) return { errors };
    this.files.set(file, { original, candidate: result.text, batches: (old?.batches ?? 0) + 1 });
    return { errors: [], text: result.text };
  }

  proposal(file: string, currentDisk: string): { original: string; candidate: string; batches: number } {
    const entry = this.files.get(file);
    if (!entry) throw new Error('No staged candidate for ' + file);
    if (entry.original !== currentDisk) throw new Error('File changed since staging; preserve current edits and restage.');
    return { ...entry };
  }

  discard(file: string): void { this.files.delete(file); }
}
