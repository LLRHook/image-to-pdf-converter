import { useState } from 'react';
import type { PdfPaper } from './core/types';
import { formatInfo, type FormatId } from './core/formats';
import { BATCH_PDF_LIMITS, canConvertImageToPdf, type BatchPdfResult } from './core/imageBatchPdf';
import { routesFrom } from './core/registry';
import { fmtBytes } from './viz/scene';

export type BatchItemStatus = 'queued' | 'active' | 'done' | 'failed';

export interface BatchItemView {
  id: string;
  file: File;
  format: FormatId | undefined;
  inspecting: boolean;
  status: BatchItemStatus;
}

export interface BatchRunState {
  phase: 'idle' | 'running' | 'done' | 'error' | 'cancelled';
  /** Measured fraction 0..1 across items/merge, or null while indeterminate. */
  progress: number | null;
  statusText: string;
  error?: string;
  result: BatchPdfResult | null;
}

interface BatchPdfProps {
  items: readonly BatchItemView[];
  run: BatchRunState;
  supportedLabel: string;
  validationError: string | null;
  liveText: string;
  onMove: (from: number, to: number) => void;
  onRemove: (id: string) => void;
  onRemoveUnsupported: () => void;
  onAdd: () => void;
  onStart: (paper: PdfPaper) => void;
  onCancel: () => void;
  onDownload: () => void;
  onEditAgain: () => void;
  onClear: () => void;
}

const paperNames = { original: 'Image size', letter: 'US Letter', a4: 'A4' } as const;

export function BatchPdf({
  items,
  run,
  supportedLabel,
  validationError,
  liveText,
  onMove,
  onRemove,
  onRemoveUnsupported,
  onAdd,
  onStart,
  onCancel,
  onDownload,
  onEditAgain,
  onClear,
}: BatchPdfProps) {
  const [paper, setPaper] = useState<PdfPaper>('original');
  const running = run.phase === 'running';
  const inspectingAny = items.some((it) => it.inspecting);
  const unsupportedCount = items.filter((it) => !it.inspecting && !canConvertImageToPdf(it.format)).length;
  const totalBytes = items.reduce((sum, it) => sum + it.file.size, 0);
  const canConvert = !running && !inspectingAny && items.length > 0 && !validationError;
  const lossy = items.some((it) =>
    !it.inspecting && canConvertImageToPdf(it.format) && routesFrom(it.format).get('pdf')?.fidelity === 'lossy',
  );
  const svg = items.some((it) => !it.inspecting && it.format === 'svg');

  return (
    <section className="bench" aria-label="Combine images into one PDF">
      <p className="sr-only" aria-live="polite">
        {liveText}
      </p>

      <div className="batch glass">
        <div className="picker-head">
          <div>
            <span>
              Combine <b className="flow-text">{items.length}</b> {items.length === 1 ? 'image' : 'images'} into one PDF
            </span>
            <div className="batch-meta">
              {fmtBytes(totalBytes)} total · up to {BATCH_PDF_LIMITS.maxFiles} images (
              {fmtBytes(BATCH_PDF_LIMITS.maxTotalInputBytes)})
            </div>
          </div>
          <div className="actions">
            <button type="button" className="ghost" onClick={onAdd} disabled={running}>
              Add images
            </button>
            <button type="button" className="ghost" onClick={onClear}>
              Start over
            </button>
          </div>
        </div>

        <div className="batch-formats">
          <span className="fam-label">Supported image formats</span>
          <div className="formats-list">{supportedLabel}</div>
        </div>

        {validationError && run.phase === 'idle' && (
          <div className="notice batch-notice" role="alert">
            <span>{validationError}</span>
            {unsupportedCount > 0 && (
              <button type="button" className="ghost batch-small" onClick={onRemoveUnsupported}>
                Remove {unsupportedCount} unsupported
              </button>
            )}
          </div>
        )}

        <ol className="batch-list" aria-label="Images in PDF page order">
          {items.map((item, i) => {
            const supported = canConvertImageToPdf(item.format);
            const badge = item.inspecting
              ? (validationError ? 'Waiting' : 'Checking…')
              : item.format && supported
                ? formatInfo(item.format).label
                : item.format
                  ? `${formatInfo(item.format).label} (unsupported)`
                  : 'Unsupported';
            return (
              <li
                key={item.id}
                className={`batch-item${!item.inspecting && !supported ? ' invalid' : ''}${item.status !== 'queued' ? ` st-${item.status}` : ''}`}
              >
                <span className="batch-num" aria-hidden="true">
                  {i + 1}
                </span>
                <div className="batch-info">
                  <div className="batch-name">{item.file.name}</div>
                  <div className="batch-sub">
                    <span className={`batch-tag${!item.inspecting && !supported ? ' err' : ''}`}>{badge}</span>
                    <span>{fmtBytes(item.file.size)}</span>
                    {item.status === 'active' && <span className="batch-st">Converting…</span>}
                    {item.status === 'done' && <span className="batch-st ok">Ready</span>}
                    {item.status === 'failed' && <span className="batch-st err">Failed</span>}
                  </div>
                </div>
                <div className="batch-btns">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Move ${item.file.name} up`}
                    title="Move up"
                    disabled={running || i === 0}
                    onClick={() => onMove(i, i - 1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Move ${item.file.name} down`}
                    title="Move down"
                    disabled={running || i === items.length - 1}
                    onClick={() => onMove(i, i + 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="icon-btn remove"
                    aria-label={`Remove ${item.file.name}`}
                    title="Remove"
                    disabled={running}
                    onClick={() => onRemove(item.id)}
                  >
                    ×
                  </button>
                </div>
              </li>
            );
          })}
        </ol>

        {run.phase === 'idle' && (
          <fieldset className="batch-paper" aria-describedby="paper-hint">
            <legend className="fam-label">Page size</legend>
            <div className="paper-choices">
              {(['original', 'letter', 'a4'] as const).map((value) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="paper"
                    value={value}
                    checked={paper === value}
                    onChange={() => setPaper(value)}
                  />
                  {paperNames[value]}
                </label>
              ))}
            </div>
            <p className="route-note" id="paper-hint">
              {paper === 'original'
                ? 'Each page matches its image. Choose a paper size for printing.'
                : (paper === 'a4' ? '210 × 297 mm' : '8.5 × 11 in') +
                  ' · Each image fits without cropping, with at least ¼ in of margin. Wide images use landscape pages.'}
            </p>
          </fieldset>
        )}

        {run.phase === 'idle' && (
          <div className="go">
            <div className="route">
              One page per image in this order. Multi-frame images can add extra pages.
              <div className="route-note">
                Processed sequentially in isolated workers on your computer. Transparent areas become white.
                {lossy && ' Some images may be re-encoded as JPEG and lose detail.'}
                {svg && ' SVGs are rendered as pixels and may be resized. Text without a bundled font is skipped.'}
              </div>
            </div>
            <button type="button" className="primary" onClick={() => onStart(paper)} disabled={!canConvert}>
              {inspectingAny && !validationError
                ? 'Checking formats…'
                : `Combine ${items.length} ${items.length === 1 ? 'image' : 'images'} into PDF`}
            </button>
          </div>
        )}

        {running && (
          <div className="batch-run">
            <div className="batch-progress-wrap">
              <div className="batch-status">{run.statusText}</div>
              <div
                className="batch-bar"
                role="progressbar"
                aria-label="PDF creation progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={run.progress !== null ? Math.round(run.progress * 100) : undefined}
              >
                <div
                  className={`batch-bar-fill${run.progress === null ? ' indeterminate' : ''}`}
                  style={run.progress !== null ? { width: `${Math.round(run.progress * 100)}%` } : undefined}
                />
              </div>
            </div>
            <button type="button" className="ghost" onClick={onCancel}>
              Cancel
            </button>
          </div>
        )}

        {run.phase === 'done' && run.result && (
          <div className="go">
            <div className="route">
              Combined {run.result.imageCount} {run.result.imageCount === 1 ? 'image' : 'images'} into{' '}
              {run.result.pages} {run.result.pages === 1 ? 'page' : 'pages'} · {fmtBytes(run.result.blob.size)} · {paperNames[paper]}
              {run.result.preservedStreams && ' · Original image data preserved without re-encoding'}
            </div>
            <div className="actions">
              <button type="button" className="primary" onClick={onDownload}>
                Download {run.result.name} · {fmtBytes(run.result.blob.size)}
              </button>
              <button type="button" className="ghost" onClick={onEditAgain}>
                Edit order
              </button>
              <button type="button" className="ghost" onClick={onClear}>
                Start over
              </button>
            </div>
          </div>
        )}

        {run.phase === 'error' && (
          <div className="go">
            <div className="notice batch-notice err" role="alert">
              {run.error}
            </div>
            <div className="actions">
              <button type="button" className="ghost" onClick={onEditAgain}>
                Edit list
              </button>
              <button type="button" className="ghost" onClick={onClear}>
                Start over
              </button>
            </div>
          </div>
        )}

        {run.phase === 'cancelled' && (
          <div className="go">
            <div className="route">Conversion cancelled. Your images are still in order for another try.</div>
            <div className="actions">
              <button type="button" className="ghost" onClick={onEditAgain}>
                Edit list
              </button>
              <button type="button" className="ghost" onClick={onClear}>
                Start over
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
