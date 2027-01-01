import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BatchPdf, type BatchItemView, type BatchRunState } from './BatchPdf';
import { FAMILIES, formatFromExtension, formatInfo, type Family, type FormatId } from './core/formats';
import { findHop, readableFormats, routesFrom } from './core/registry';
import type { Route } from './core/graph';
import {
  canConvertImageToPdf,
  moveBatchItem,
  pdfCompatibleImageFormats,
  runImageBatchToPdf,
  supportedBatchImageLabels,
  validateImageBatch,
  type BatchPdfHandle,
} from './core/imageBatchPdf';
import { runRoute, type RunHandle, type RunResult } from './core/runner';
import { now } from './core/clock';
import { engineName } from './core/engineNames';
import { activeStage, initialState, reduce, withOutputStructure, type FileView, type VizState } from './viz/model';
import { XRay } from './viz/XRay';
import { inspect } from './viz/inspect';
import { fmtBytes, fmtMs } from './viz/scene';
import type { FileStructure } from './core/structure/types';

const FAMILY_LABEL: Record<Family, string> = {
  image: 'Images',
  document: 'Documents',
  data: 'Data',
  audio: 'Audio',
  video: 'Video',
  archive: 'Archives',
};

const FIDELITY_LABEL = { lossless: 'exact', lossy: 'some quality loss', semantic: 'layout may change', raster: 'saved as an image' } as const;

interface Picked {
  file: File;
  format: FormatId | undefined;
  structure: FileStructure | null;
  inspecting: boolean;
}

const fileView = (p: Picked, format: FormatId): FileView => ({
  name: p.file.name,
  format,
  size: p.file.size,
  structure: p.structure,
});

const IDLE_BATCH_RUN: BatchRunState = { phase: 'idle', progress: null, statusText: '', result: null };

export default function App() {
  const [picked, setPicked] = useState<Picked | null>(null);
  const [target, setTarget] = useState<FormatId | null>(null);
  /** The current run's visual; null shows the idle visual of the picked file. */
  const [viz, setViz] = useState<VizState | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [batch, setBatch] = useState<BatchItemView[] | null>(null);
  const [batchRun, setBatchRun] = useState<BatchRunState>(IDLE_BATCH_RUN);
  const [batchLive, setBatchLive] = useState('');
  const [dragging, setDragging] = useState(false);
  const run = useRef<RunHandle | null>(null);
  const batchHandle = useRef<BatchPdfHandle | null>(null);
  const runSeq = useRef(0);
  const batchRunSeq = useRef(0);
  const batchItemId = useRef(0);
  const batchRef = useRef<BatchItemView[] | null>(null);
  batchRef.current = batch;
  const inputInspectAbort = useRef<AbortController | null>(null);
  const outputInspectAbort = useRef<AbortController | null>(null);
  const batchInspectAbort = useRef<AbortController | null>(null);
  const batchInspectQueue = useRef<BatchItemView[]>([]);
  const batchInspectRunning = useRef(false);
  const filePickMode = useRef<'replace' | 'append'>('replace');
  const pendingViz = useRef<{ state: VizState | null; raf: number }>({ state: null, raf: 0 });
  const downloadUrl = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const routes = useMemo(() => (picked?.format ? routesFrom(picked.format) : new Map<FormatId, Route>()), [picked?.format]);
  const readable = useMemo(() => readableFormats(), []);
  const batchSupportedLabel = useMemo(() => supportedBatchImageLabels(), []);
  const batchAccept = useMemo(
    () =>
      pdfCompatibleImageFormats()
        .flatMap((id) => formatInfo(id).exts.map((e) => `.${e}`))
        .join(','),
    [],
  );

  const releaseDownload = () => {
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    downloadUrl.current = null;
  };

  const cancelPendingViz = useCallback(() => {
    if (pendingViz.current.raf) {
      cancelAnimationFrame(pendingViz.current.raf);
      pendingViz.current.raf = 0;
    }
    pendingViz.current.state = null;
  }, []);

  const cancelInputInspect = useCallback(() => {
    inputInspectAbort.current?.abort();
    inputInspectAbort.current = null;
  }, []);

  const cancelOutputInspect = useCallback(() => {
    outputInspectAbort.current?.abort();
    outputInspectAbort.current = null;
  }, []);

  const cancelBatchInspect = useCallback(() => {
    batchInspectQueue.current = [];
    batchInspectRunning.current = false;
    batchInspectAbort.current?.abort();
    batchInspectAbort.current = null;
  }, []);

  const resetBatchRun = useCallback(() => {
    batchRunSeq.current++;
    batchHandle.current?.cancel();
    batchHandle.current = null;
    releaseDownload();
    setBatchRun(IDLE_BATCH_RUN);
    setBatch((prev) => (prev ? prev.map((it) => (it.status === 'queued' ? it : { ...it, status: 'queued' })) : null));
  }, []);

  const resetRun = useCallback(() => {
    runSeq.current++;
    cancelPendingViz();
    cancelOutputInspect();
    run.current?.cancel();
    run.current = null;
    releaseDownload();
    setResult(null);
    setViz(null);
    setTarget(null);
  }, [cancelOutputInspect, cancelPendingViz]);

  const clear = useCallback(() => {
    cancelInputInspect();
    cancelBatchInspect();
    resetRun();
    resetBatchRun();
    setPicked(null);
    setBatch(null);
    setBatchLive('');
    if (inputRef.current) inputRef.current.value = '';
  }, [cancelBatchInspect, cancelInputInspect, resetBatchRun, resetRun]);

  /** Drain queued batch items sequentially so at most one inspect worker runs at a time. */
  const enqueueBatchInspect = useCallback((added: readonly BatchItemView[]) => {
    if (added.length === 0) return;
    batchInspectQueue.current.push(...added);
    if (batchInspectRunning.current) return;
    batchInspectRunning.current = true;
    const controller = new AbortController();
    batchInspectAbort.current = controller;
    void (async () => {
      try {
        while (batchInspectQueue.current.length > 0 && !controller.signal.aborted) {
          const entry = batchInspectQueue.current.shift()!;
          try {
            const r = await inspect(entry.file, entry.file.name, undefined, controller.signal);
            if (controller.signal.aborted) return;
            setBatch((prev) =>
              prev
                ? prev.map((it) =>
                    it.id === entry.id ? { ...it, format: r.format ?? it.format, inspecting: false } : it,
                  )
                : prev,
            );
          } catch {
            if (controller.signal.aborted) return;
            setBatch((prev) =>
              prev ? prev.map((it) => (it.id === entry.id ? { ...it, inspecting: false } : it)) : prev,
            );
          }
        }
      } finally {
        if (batchInspectAbort.current === controller) {
          batchInspectAbort.current = null;
          batchInspectRunning.current = false;
        }
      }
    })();
  }, []);

  const makeBatchEntries = useCallback(
    (files: readonly File[]): BatchItemView[] =>
      files.map((file) => ({
        id: `img-${++batchItemId.current}`,
        file,
        format: formatFromExtension(file.name),
        inspecting: true,
        status: 'queued',
      })),
    [],
  );

  const chooseBatch = useCallback(
    (files: readonly File[]) => {
      cancelInputInspect();
      cancelBatchInspect();
      resetRun();
      resetBatchRun();
      setPicked(null);
      const entries = makeBatchEntries(files);
      setBatch(entries);
      setBatchLive(`Added ${entries.length} ${entries.length === 1 ? 'image' : 'images'} for PDF.`);
      enqueueBatchInspect(entries);
    },
    [cancelBatchInspect, cancelInputInspect, enqueueBatchInspect, makeBatchEntries, resetBatchRun, resetRun],
  );

  const appendBatchFiles = useCallback(
    (files: readonly File[]) => {
      if (files.length === 0) return;
      const entries = makeBatchEntries(files);
      if (batchRef.current) {
        resetBatchRun();
        setBatch((prev) => [...(prev ?? []), ...entries]);
        setBatchLive(`Added ${entries.length} more ${entries.length === 1 ? 'image' : 'images'}.`);
        enqueueBatchInspect(entries);
        return;
      }
      if (picked) {
        const needsInspect = picked.inspecting;
        const first: BatchItemView = {
          id: `img-${++batchItemId.current}`,
          file: picked.file,
          format: picked.format,
          inspecting: needsInspect,
          status: 'queued',
        };
        cancelInputInspect();
        cancelBatchInspect();
        resetRun();
        resetBatchRun();
        setPicked(null);
        setBatch([first, ...entries]);
        setBatchLive(`Combined ${1 + entries.length} images into PDF queue.`);
        enqueueBatchInspect(needsInspect ? [first, ...entries] : entries);
        return;
      }
      chooseBatch(files);
    },
    [
      cancelBatchInspect,
      cancelInputInspect,
      chooseBatch,
      enqueueBatchInspect,
      makeBatchEntries,
      picked,
      resetBatchRun,
      resetRun,
    ],
  );

  const openPicker = useCallback(
    (mode: 'replace' | 'append') => {
      const el = inputRef.current;
      if (!el) return;
      filePickMode.current = mode;
      el.accept = mode === 'append' ? batchAccept : '';
      el.click();
    },
    [batchAccept],
  );

  const choose = useCallback(async (file: File) => {
    cancelInputInspect();
    cancelBatchInspect();
    resetRun();
    resetBatchRun();
    setBatch(null);
    const controller = new AbortController();
    inputInspectAbort.current = controller;
    const guess = formatFromExtension(file.name);
    setPicked({ file, format: guess, structure: null, inspecting: true });
    try {
      const r = await inspect(file, file.name, undefined, controller.signal);
      if (controller.signal.aborted) return;
      setPicked((p) => (p?.file === file ? { file, format: r.format ?? guess, structure: r.structure, inspecting: false } : p));
    } catch {
      if (controller.signal.aborted) return;
      setPicked((p) => (p?.file === file ? { ...p, inspecting: false } : p));
    } finally {
      if (inputInspectAbort.current === controller) inputInspectAbort.current = null;
    }
  }, [cancelBatchInspect, cancelInputInspect, resetBatchRun, resetRun]);

  const handleSelectedFiles = useCallback(
    (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      const files = Array.from(fileList);
      if (files.length === 1 && !batchRef.current) {
        void choose(files[0]!);
      } else if (batchRef.current && batchRun.phase !== 'running') {
        appendBatchFiles(files);
      } else {
        chooseBatch(files);
      }
    },
    [appendBatchFiles, batchRun.phase, choose, chooseBatch],
  );

  // Idle visual: the inspected input with no route yet.
  const idle = useMemo(() => {
    if (!picked?.format) return null;
    const route: Route = { from: picked.format, to: picked.format, hops: [], cost: 0, fidelity: 'lossless', notes: [] };
    return initialState(fileView(picked, picked.format), route, now());
  }, [picked]);
  const shown = viz ?? idle;

  const start = useCallback(() => {
    if (!picked?.format || !target) return;
    const route = routes.get(target);
    if (!route) return;
    const seq = ++runSeq.current;
    cancelPendingViz();
    cancelOutputInspect();
    releaseDownload();
    setResult(null);
    let state = initialState(fileView(picked, picked.format), route, now());
    setViz(state);
    const flushViz = (next: VizState) => {
      cancelPendingViz();
      setViz(next);
    };
    const scheduleViz = (next: VizState) => {
      pendingViz.current.state = next;
      if (!pendingViz.current.raf) {
        pendingViz.current.raf = requestAnimationFrame(() => {
          pendingViz.current.raf = 0;
          const queued = pendingViz.current.state;
          pendingViz.current.state = null;
          if (queued && runSeq.current === seq) setViz(queued);
        });
      }
    };
    const handle = runRoute(
      route,
      picked.file,
      picked.file.name,
      (ev) => {
        if (ev.type === 'log' || runSeq.current !== seq) return; // engine diagnostics or stale run
        state = reduce(state, ev, findHop);
        if (ev.type === 'progress' || ev.type === 'asset') {
          scheduleViz(state);
        } else {
          flushViz(state);
        }
        if (ev.type === 'done') {
          const res = ev.result;
          setResult(res);
          run.current = null;
          const controller = new AbortController();
          outputInspectAbort.current = controller;
          // Parse the real output so the expected layout resolves into the true one.
          inspect(res.blob, res.name, res.format, controller.signal)
            .then((r) => {
              if (controller.signal.aborted || runSeq.current !== seq) return;
              if (r.structure) {
                state = withOutputStructure(state, r.structure);
                setViz(state);
              }
            })
            .catch(() => {})
            .finally(() => {
              if (outputInspectAbort.current === controller) outputInspectAbort.current = null;
            });
        }
        if (ev.type === 'error' || ev.type === 'cancelled') run.current = null;
      },
    );
    run.current = handle;
    handle.done.catch(() => {});
  }, [picked, target, routes, cancelOutputInspect, cancelPendingViz]);

  const triggerDownload = (blob: Blob, name: string) => {
    releaseDownload();
    // A generic type makes every browser save the file instead of opening
    // displayable types (Firefox would open an image/webp blob in place).
    const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
    downloadUrl.current = url;
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const download = () => {
    if (!result) return;
    triggerDownload(result.blob, result.name);
  };

  const downloadBatch = () => {
    if (!batchRun.result) return;
    triggerDownload(batchRun.result.blob, batchRun.result.name);
  };

  const batchValidationError = useMemo(() => {
    if (!batch) return null;
    return validateImageBatch(batch.map((it) => ({ id: it.id, file: it.file, name: it.file.name, format: it.format })));
  }, [batch]);

  const moveBatch = useCallback((from: number, to: number) => {
    setBatch((prev) => {
      if (!prev) return prev;
      const moved = prev[from];
      if (!moved || to < 0 || to >= prev.length) return prev;
      setBatchLive(`Moved ${moved.file.name} to page ${to + 1} of ${prev.length}.`);
      return moveBatchItem(prev, from, to);
    });
  }, []);

  const removeBatchItem = useCallback(
    (id: string) => {
      setBatch((prev) => {
        if (!prev) return prev;
        const removed = prev.find((it) => it.id === id);
        const next = prev.filter((it) => it.id !== id);
        if (next.length === 0) {
          cancelBatchInspect();
          setBatchLive('Cleared image list.');
          return null;
        }
        if (removed) setBatchLive(`Removed ${removed.file.name}. ${next.length} remaining.`);
        return next;
      });
    },
    [cancelBatchInspect],
  );

  const removeUnsupportedBatchItems = useCallback(() => {
    setBatch((prev) => {
      if (!prev) return prev;
      const next = prev.filter((it) => it.inspecting || canConvertImageToPdf(it.format));
      if (next.length === 0) {
        setBatchLive('Removed all unsupported files.');
        return null;
      }
      setBatchLive(`Removed unsupported files. ${next.length} remaining.`);
      return next;
    });
  }, []);

  const startBatch = useCallback(() => {
    if (!batch || batch.length === 0) return;
    const seq = ++batchRunSeq.current;
    releaseDownload();
    const total = batch.length;
    setBatch((prev) => (prev ? prev.map((it) => ({ ...it, status: 'queued' })) : prev));
    setBatchRun({ phase: 'running', progress: 0, statusText: `Starting ${total} ${total === 1 ? 'image' : 'images'}…`, result: null });
    setBatchLive(`Combining ${total} ${total === 1 ? 'image' : 'images'} into one PDF.`);

    const handle = runImageBatchToPdf(
      batch.map((it) => ({ id: it.id, file: it.file, name: it.file.name, format: it.format })),
      (ev) => {
        if (batchRunSeq.current !== seq) return;
        const stagesTotal = total > 1 ? total + 1 : 1;
        switch (ev.type) {
          case 'item-start':
            setBatch((prev) =>
              prev ? prev.map((it, idx) => (idx === ev.index ? { ...it, status: 'active' } : it)) : prev,
            );
            setBatchRun({
              phase: 'running',
              progress: ev.index / stagesTotal,
              statusText: `Converting image ${ev.index + 1} of ${ev.total}: ${ev.name}`,
              result: null,
            });
            break;
          case 'item-asset':
            setBatchRun((prev) =>
              prev.phase === 'running'
                ? {
                    ...prev,
                    statusText: ev.total
                      ? `Downloading converter (first time only): ${fmtBytes(ev.loaded)} of ${fmtBytes(ev.total)}`
                      : `Downloading converter (first time only): ${fmtBytes(ev.loaded)}`,
                  }
                : prev,
            );
            break;
          case 'item-done':
            setBatch((prev) =>
              prev ? prev.map((it, idx) => (idx === ev.index ? { ...it, status: 'done' } : it)) : prev,
            );
            setBatchRun({
              phase: 'running',
              progress: (ev.index + 1) / stagesTotal,
              statusText: `Converted ${ev.index + 1} of ${ev.total} images`,
              result: null,
            });
            break;
          case 'merge-start':
            setBatchRun({
              phase: 'running',
              progress: total / stagesTotal,
              statusText: `Combining ${ev.total} images into one PDF…`,
              result: null,
            });
            break;
          case 'merge-asset':
            setBatchRun((prev) =>
              prev.phase === 'running'
                ? {
                    ...prev,
                    statusText: ev.total
                      ? `Downloading PDF combiner (first time only): ${fmtBytes(ev.loaded)} of ${fmtBytes(ev.total)}`
                      : `Downloading PDF combiner (first time only): ${fmtBytes(ev.loaded)}`,
                  }
                : prev,
            );
            break;
          case 'merge-progress':
            setBatchRun({
              phase: 'running',
              progress: (total + ev.value) / stagesTotal,
              statusText: `Combining pages into one PDF (${Math.floor(ev.value * 100)}%)…`,
              result: null,
            });
            break;
          case 'done':
            batchHandle.current = null;
            setBatchRun({
              phase: 'done',
              progress: 1,
              statusText: `Done — ${ev.result.pages} pages`,
              result: ev.result,
            });
            setBatchLive(`Combined ${ev.result.imageCount} images into ${ev.result.name} (${ev.result.pages} pages).`);
            break;
          case 'error':
            batchHandle.current = null;
            if (ev.index !== undefined) {
              setBatch((prev) =>
                prev ? prev.map((it, idx) => (idx === ev.index ? { ...it, status: 'failed' } : it)) : prev,
              );
            }
            setBatchRun({ phase: 'error', progress: null, statusText: '', error: ev.message, result: null });
            setBatchLive(`Failed: ${ev.message}`);
            break;
          case 'cancelled':
            batchHandle.current = null;
            setBatchRun({ phase: 'cancelled', progress: null, statusText: '', result: null });
            setBatchLive('Cancelled.');
            break;
        }
      },
    );
    batchHandle.current = handle;
    handle.done.catch(() => {});
  }, [batch]);

  // Drag & drop anywhere, paste from clipboard.
  useEffect(() => {
    const over = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
        setDragging(true);
      }
    };
    const leave = (e: DragEvent) => {
      if (e.relatedTarget === null) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      setDragging(false);
      handleSelectedFiles(e.dataTransfer?.files ?? null);
    };
    const paste = (e: ClipboardEvent) => {
      handleSelectedFiles(e.clipboardData?.files ?? null);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paste', paste);
    };
  }, [handleSelectedFiles]);

  useEffect(
    () => () => {
      cancelPendingViz();
      cancelInputInspect();
      cancelOutputInspect();
      cancelBatchInspect();
      run.current?.cancel();
      run.current = null;
      batchHandle.current?.cancel();
      batchHandle.current = null;
      releaseDownload();
    },
    [cancelBatchInspect, cancelInputInspect, cancelOutputInspect, cancelPendingViz],
  );

  const running = viz?.phase === 'running';
  const grouped = useMemo(() => {
    const m = new Map<Family, Route[]>();
    for (const r of routes.values()) {
      const fam = formatInfo(r.to).family;
      if (fam === 'archive') continue;
      m.set(fam, [...(m.get(fam) ?? []), r]);
    }
    for (const list of m.values()) list.sort((a, b) => a.cost - b.cost);
    return FAMILIES.filter((f) => m.has(f)).map((f) => [f, m.get(f)!] as const);
  }, [routes]);

  const chosen = target ? routes.get(target) : undefined;
  const liveText = shown ? describeLive(shown) : '';

  return (
    <div className={`app${dragging ? ' dragging' : ''}`}>
      <div className="backdrop" aria-hidden="true">
        <i className="b1" />
        <i className="b2" />
        <i className="b3" />
        <i className="b4" />
        <i className="grain" />
      </div>
      <header className="top">
        <div className="mark">
          any<span>to</span>any
        </div>
        <div className="top-note glass">
          <span className="dot" /> Files stay on your computer
        </div>
      </header>

      {!picked && !batch && (
        <section className="hero">
          <h1>
            Convert files
            <br />
            <em>without uploading them.</em>
          </h1>
          <p className="lede">
            Works with images, documents, spreadsheets, audio and video. Pick a file to convert, or select
            several images to combine them in order into one PDF. Everything happens in this browser tab.
          </p>
          <button className="drop glass" onClick={() => openPicker('replace')}>
            <span className="drop-title">Choose a file</span>
            <span className="drop-sub">or drag one file, or multiple images to make one PDF</span>
          </button>
          <Formats readable={readable} />
          <Privacy />
        </section>
      )}

      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const mode = filePickMode.current;
          filePickMode.current = 'replace';
          e.target.accept = '';
          if (mode === 'append') {
            if (e.target.files?.length) appendBatchFiles(Array.from(e.target.files));
          } else {
            handleSelectedFiles(e.target.files);
          }
          e.target.value = '';
        }}
      />

      {batch && (
        <BatchPdf
          items={batch}
          run={batchRun}
          supportedLabel={batchSupportedLabel}
          validationError={batchValidationError}
          liveText={batchLive}
          onMove={moveBatch}
          onRemove={removeBatchItem}
          onRemoveUnsupported={removeUnsupportedBatchItems}
          onAdd={() => openPicker('append')}
          onStart={startBatch}
          onCancel={() => batchHandle.current?.cancel()}
          onDownload={downloadBatch}
          onEditAgain={resetBatchRun}
          onClear={clear}
        />
      )}

      {picked && !batch && (
        <section className="bench">
          <XRay state={shown} label={liveText || `Structure of ${picked.file.name}`} />
          <p className="sr-only" aria-live="polite">
            {liveText}
          </p>

          {!picked.format && !picked.inspecting && (
            <div className="notice">
              We couldn&rsquo;t tell what kind of file this is. Check that its name ends in the right extension,
              like .jpg or .docx.
            </div>
          )}

          {picked.format && !running && !result && (
            <div className="picker glass">
              <div className="picker-head">
                <span>
                  Convert <b className="flow-text">{formatInfo(picked.format).label}</b> to
                </span>
                <div className="actions">
                  {canConvertImageToPdf(picked.format) && (
                    <button type="button" className="ghost" onClick={() => openPicker('append')}>
                      Add images for PDF
                    </button>
                  )}
                  <button type="button" className="ghost" onClick={clear}>
                    Choose another file
                  </button>
                </div>
              </div>
              {grouped.length === 0 && !picked.inspecting && (
                <div className="notice">{formatInfo(picked.format).label} files can&rsquo;t be converted yet.</div>
              )}
              {grouped.map(([fam, list]) => (
                <div className="fam" key={fam}>
                  <div className="fam-label">{FAMILY_LABEL[fam]}</div>
                  <div className="chips">
                    {list.map((r) => (
                      <button
                        key={r.to}
                        className={`chip${target === r.to ? ' on' : ''}`}
                        onClick={() => setTarget(r.to)}
                        title={r.hops.map((h) => engineName(h.engine)).join(' → ')}
                      >
                        {formatInfo(r.to).label}
                        {r.fidelity !== 'lossless' && <small>{FIDELITY_LABEL[r.fidelity]}</small>}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {chosen && (
                <div className="go">
                  <div className="route">
                    {chosen.hops.map((h, i) => (
                      <span key={i}>
                        {i > 0 && <i>→</i>}
                        {engineName(h.engine)} <small>{formatInfo(h.from).label}→{formatInfo(h.to).label}</small>
                      </span>
                    ))}
                    {chosen.notes.map((n) => (
                      <div className="route-note" key={n}>
                        {n}
                      </div>
                    ))}
                  </div>
                  <button className="primary" onClick={start}>
                    Convert to {formatInfo(chosen.to).label}
                  </button>
                </div>
              )}
            </div>
          )}

          {running && (
            <div className="controls glass">
              <Stages viz={viz!} />
              <button className="ghost" onClick={() => run.current?.cancel()}>
                Cancel
              </button>
            </div>
          )}

          {viz && !running && (
            <div className="controls glass">
              <Stages viz={viz} />
              <div className="actions">
                {result && (
                  <button className="primary" onClick={download}>
                    Download {result.name}
                    {result.bundle ? ` (${result.bundle.count} files)` : ''} · {fmtBytes(result.blob.size)}
                  </button>
                )}
                <button className="ghost" onClick={resetRun}>
                  Convert again
                </button>
                <button className="ghost" onClick={clear}>
                  Start over
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      <footer className="foot">
        <span>
          Free and open source (GPL-3.0). Built on ImageMagick, MuPDF, resvg, pandoc, Typst, SheetJS, Mediabunny
          and FFmpeg.
        </span>
        <a href="https://github.com/LLRHook/image-to-pdf-converter" rel="noreferrer noopener">
          Source code
        </a>
      </footer>
    </div>
  );
}

function describeLive(v: VizState): string {
  if (!v.route.hops.length) return '';
  if (v.phase === 'done') return `Done in ${fmtMs((v.endedAt ?? 0) - v.startedAt)}.`;
  if (v.phase === 'error') return `Failed: ${v.error}`;
  if (v.phase === 'cancelled') return 'Cancelled.';
  const st = activeStage(v)?.stage;
  if (!st) return 'Starting…';
  return `${st.label}${st.progress !== null ? `, ${Math.floor(st.progress * 100)}%` : ''}`;
}

function Stages({ viz }: { viz: VizState }) {
  const t = now();
  return (
    <ol className="stages">
      {viz.hops.map((h, i) =>
        h.stages.map((s, j) => (
          <li key={`${i}-${j}`} className={s.status}>
            <span className="st-dot" />
            <span className="st-label">
              {viz.hops.length > 1 && j === 0 ? `${engineName(h.engine)} · ` : ''}
              {s.label}
            </span>
            <span className="st-time">
              {s.status === 'active' && s.progress !== null
                ? `${Math.floor(s.progress * 100)}%`
                : s.startedAt !== undefined
                  ? fmtMs((s.endedAt ?? t) - s.startedAt)
                  : ''}
            </span>
          </li>
        )),
      )}
    </ol>
  );
}

function Formats({ readable }: { readable: Set<FormatId> }) {
  const byFam = new Map<Family, string[]>();
  for (const id of readable) {
    const f = formatInfo(id);
    if (f.family === 'archive') continue;
    byFam.set(f.family, [...(byFam.get(f.family) ?? []), f.label]);
  }
  if (!byFam.size) return null;
  return (
    <div className="formats">
      {FAMILIES.filter((f) => byFam.has(f)).map((f) => (
        <div key={f}>
          <div className="fam-label">{FAMILY_LABEL[f]}</div>
          <div className="formats-list">{byFam.get(f)!.join(' · ')}</div>
        </div>
      ))}
    </div>
  );
}

function Privacy() {
  return (
    <div className="privacy">
      <div className="privacy-title">Your files stay private</div>
      <ul>
        <li className="glass">
          <b>Nothing is uploaded</b> Your file is converted on your own computer. It is never sent to a server.
        </li>
        <li className="glass">
          <b>No outside connections</b> The page only loads its own converters from this website. It can&rsquo;t
          send your data anywhere.
        </li>
        <li className="glass">
          <b>Nothing is saved</b> Your file is only held in memory while it converts. Close the tab and it&rsquo;s
          gone.
        </li>
      </ul>
    </div>
  );
}
