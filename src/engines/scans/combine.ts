import { EngineUnsupportedError, type EngineContext, type MergePdfJob } from '../../core/types';
import { readScan, type Scan } from './read';
import { writeScans } from './write';

// Fall back as a unit. Mixing individual routes could lose frame order or
// force the regular merger to open partially generated PDFs.
export async function combineScans(job: MergePdfJob, ctx: EngineContext): Promise<Blob> {
  const unsupported = () => new EngineUnsupportedError('These images need the full converter.');
  const { inputs, paper } = job;
  if (!paper || paper === 'original' || !inputs.length || inputs.length > (job.maxPages ?? 500)) throw unsupported();
  const scans: Scan[] = [];
  for (const file of inputs) {
    const scan = await readScan(file);
    if (!scan) throw unsupported();
    scans.push(scan);
    ctx.progress(scans.length / inputs.length);
  }
  const output = writeScans(scans, paper);
  if (output.size > (job.maxOutputBytes ?? 512 * 1024 * 1024)) throw unsupported();
  return output;
}
