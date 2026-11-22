import { ScriptHelpers } from 'Shared/ScriptHelpers';
import { FfmpegHelpers } from 'Shared/FfmpegHelpers';

/**
 * @description Apply intelligent video filters based on content type, year, and genre to improve compression while maintaining quality. Retains static HDR color tags.
 * @author Vincent Courcelle
 * @revision 49
 * @param {int} NoiseRetention How much noise/grain to keep (1=aggressive denoise, 10=keep all noise). Lower values = more denoise = better compression. Animation can tolerate lower values. Default: 3. Override variable key(s): `NoiseRetention`, `CleaningFilters.NoiseRetention`.
 * @param {bool} SkipDenoise Skip all denoising filters entirely (overrides NoiseRetention). Override variable key: `SkipDenoise`.
 * @param {bool} AggressiveCompression Enable aggressive compression for old/restored content (stronger denoise, auto-enabled for pre-1990 content). Override variable key: `AggressiveCompression`.
 * @param {bool} UseCPUFilters Prefer CPU filters (hqdn3d, deband, gradfun) when available. Default: false (use hardware filters). Override variable key: `UseCPUFilters`.
 * @param {bool} AllowCpuFiltersWithHardwareEncode Allow CPU filters even when a hardware encoder is detected (enables hybrid hw+cpu pipelines). Default: true. Override variable key: `AllowCpuFiltersWithHardwareEncode`.
 * @param {bool} AutoDeinterlace Auto-detect interlaced content and enable deinterlacing (uses a quick `idet` probe). Default: true. Override variable key: `AutoDeinterlace`.
 * @param {bool} MpDecimateAnimation Enable auto `mpdecimate` for animation/anime sources (drops duplicate frames). Default: false. Override variable key: `MpDecimateAnimation`.
 * @param {bool} QsvLookAhead Enable QSV encoder lookahead (slower but better compression/quality). Default: true. Override variable key(s): `QsvLookAhead`, `CleaningFilters.QsvTune.LookAhead`.
 * @param {('auto'|'qsv'|'cpu'|'both'|'off')} DenoiseMode Denoise method. Auto selects QSV for QSV encoders and CPU for software encoders. Default: auto.
 * @output Cleaned video
 */
function Script(
    NoiseRetention,
    SkipDenoise,
    AggressiveCompression,
    UseCPUFilters,
    AllowCpuFiltersWithHardwareEncode,
    AutoDeinterlace,
    MpDecimateAnimation,
    QsvLookAhead,
    DenoiseMode
) {
    Logger.ILog('Cleaning filters.js revision 49 loaded');

    const helpers = new ScriptHelpers();
    const ffmpegHelpers = new FfmpegHelpers();
    const toEnumerableArray = (v, m) => helpers.toEnumerableArray(v, m);
    const safeString = (v) => helpers.safeString(v);
    const truthy = (v) => helpers.truthy(v);
    const clampNumber = (v, min, max) => helpers.clampNumber(v, min, max);

    const listAdd = (l, i) => helpers.listAdd(l, i);
    const listAddUnique = (l, i) => helpers.listAddUnique(l, i);
    const listCount = (l) => helpers.listCount(l);
    const listRemoveAt = (l, idx) => helpers.listRemoveAt(l, idx);
    const ensureArgWithValue = (l, f, v, p) => helpers.ensureArgWithValue(l, f, v, p);
    const removeArgWithValue = (l, p) => helpers.removeArgWithValue(l, p);
    const extractYearFromFilename = (f) => helpers.extractYearFromFilename(f);
    const detectHardwareEncoder = (v) => helpers.detectHardwareEncoder(v);
    const detectTargetBitDepth = (v) => helpers.detectTargetBitDepth(v);
    const asJoinedString = (v) => helpers.asJoinedString(v);

    // Parameter normalization and defaults
    // NoiseRetention: 1-10 scale (1=aggressive denoise, 10=keep all noise). Default: 3
    if (NoiseRetention === undefined || NoiseRetention === null) {
        NoiseRetention = parseInt(Variables.NoiseRetention || Variables['CleaningFilters.NoiseRetention'], 10);
    }
    if (isNaN(NoiseRetention) || NoiseRetention < 1 || NoiseRetention > 10) {
        NoiseRetention = 3; // Default: aggressive denoise for compression
    }
    NoiseRetention = clampNumber(NoiseRetention, 1, 10);

    SkipDenoise = truthy(SkipDenoise) || truthy(Variables.SkipDenoise);
    AggressiveCompression = truthy(AggressiveCompression) || truthy(Variables.AggressiveCompression);
    UseCPUFilters = truthy(UseCPUFilters) || truthy(Variables.UseCPUFilters);

    // AllowCpuFiltersWithHardwareEncode defaults to TRUE (allow hybrid hw+cpu pipelines)
    if (AllowCpuFiltersWithHardwareEncode === undefined || AllowCpuFiltersWithHardwareEncode === null) {
        AllowCpuFiltersWithHardwareEncode = Variables.AllowCpuFiltersWithHardwareEncode;
    }
    AllowCpuFiltersWithHardwareEncode = AllowCpuFiltersWithHardwareEncode !== false; // default true

    // AutoDeinterlace defaults to TRUE
    if (AutoDeinterlace === undefined || AutoDeinterlace === null) {
        AutoDeinterlace = Variables.AutoDeinterlace;
    }
    AutoDeinterlace = AutoDeinterlace !== false; // default true

    function optionalBool(value) {
        if (value === null || value === undefined) return null;
        if (value === true || value === 1) return true;
        if (value === false || value === 0) return false;
        const s = String(value).trim().toLowerCase();
        if (!s) return null;
        if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
        if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
        return null;
    }

    function firstOptionalBool(values, defaultValue) {
        for (let i = 0; i < values.length; i++) {
            const parsed = optionalBool(values[i]);
            if (parsed !== null) return parsed;
        }
        return defaultValue;
    }

    // MpDecimateAnimation defaults to FALSE. When true, animation/anime sources are probed before enabling
    // mpdecimate. Use Variables.ForceMpDecimate to bypass the probe and force it on.
    const mpDecimateAnimationEnabled = firstOptionalBool([MpDecimateAnimation, Variables.MpDecimateAnimation], false);

    // QsvLookAhead defaults to TRUE
    if (QsvLookAhead === undefined || QsvLookAhead === null) {
        QsvLookAhead = Variables.QsvLookAhead || Variables['CleaningFilters.QsvTune.LookAhead'];
    }
    QsvLookAhead = QsvLookAhead !== false; // default true

    // Always probe noise (for NoiseRetention logic) - this replaces AutoNoiseDenoise
    const AutoNoiseDenoise = !SkipDenoise;

    function normalizeDenoiseMode(value) {
        const v = safeString(value).trim().toLowerCase();
        if (!v) return 'auto';
        if (v === 'auto') return 'auto';
        if (v === 'qsv' || v === 'vpp' || v === 'vpp_qsv') return 'qsv';
        if (v === 'cpu' || v === 'hqdn3d') return 'cpu';
        if (v === 'both' || v === 'hybrid') return 'both';
        if (v === 'off' || v === 'none' || v === 'disabled' || v === 'disable') return 'off';
        return 'auto';
    }

    function normalizeBitrateToKbps(value) {
        if (!value || isNaN(value)) return 0;
        // FileFlows VideoInfo.Bitrate is typically in bits/sec. If it's already in kbps this won't trip.
        if (value > 1000000) return Math.round(value / 1000);
        return Math.round(value);
    }

    function firstDefinedVariableNumber(keys, defaultValue) {
        const list = keys || [];
        for (let i = 0; i < list.length; i++) {
            const key = list[i];
            let val = null;
            try {
                val = Variables[key];
            } catch (err) {}
            if (val === null || val === undefined) continue;
            const s = String(val).trim();
            if (!s) continue;
            const n = parseFloat(s);
            if (!isNaN(n)) return n;
        }
        return defaultValue;
    }

    function firstDefinedVariableString(keys, defaultValue) {
        const list = keys || [];
        for (let i = 0; i < list.length; i++) {
            const key = list[i];
            let val = null;
            try {
                val = Variables[key];
            } catch (err) {}
            if (val === null || val === undefined) continue;
            const s = String(val).trim();
            if (!s) continue;
            return s;
        }
        return defaultValue;
    }

    const safeTokenString = safeString;

    // Use FfmpegHelpers for filter manipulation
    const flattenFilterExpressions = (filters) => ffmpegHelpers.flattenFilterExpressions(filters);
    const mergeVppQsv = (existing, desired) => ffmpegHelpers.mergeVppQsv(existing, desired);
    function tryAppendFilterToBuilderList(videoStream, propName, filter) {
        if (!videoStream || !propName || !filter) return false;
        let current = null;
        try {
            current = videoStream[propName];
        } catch (err) {
            return false;
        }

        // Some runner versions expose Filter as a single string (one filtergraph).
        try {
            if (typeof current === 'string') {
                const existing = String(current || '').trim();
                if (!existing) {
                    videoStream[propName] = filter;
                    return true;
                }
                const parts = existing
                    .split(',')
                    .map((x) => x.trim())
                    .filter((x) => x);
                if (parts.indexOf(filter) >= 0) return true;
                videoStream[propName] = existing + ',' + filter;
                return true;
            }
        } catch (err) {}

        // If it's already a mutable JS/.NET list, use it.
        if (listAddUnique(current, filter)) return true;

        // Try replacing fixed-size arrays (eg: System.String[]) with a new array that includes the filter.
        try {
            const existing = toEnumerableArray(current, 2000)
                .map(safeTokenString)
                .filter((x) => x);
            if (existing.indexOf(filter) >= 0) return true;
            const newArr = System.Array.CreateInstance(System.String, existing.length + 1);
            for (let i = 0; i < existing.length; i++) newArr.SetValue(existing[i], i);
            newArr.SetValue(filter, existing.length);
            videoStream[propName] = newArr;
            return true;
        } catch (err) {}

        // Last resort: assign a JS array and hope the runner can enumerate it.
        try {
            const existing = toEnumerableArray(current, 2000)
                .map(safeTokenString)
                .filter((x) => x);
            if (existing.indexOf(filter) >= 0) return true;
            videoStream[propName] = existing.concat([filter]);
            return true;
        } catch (err) {}

        return false;
    }

    function ensureSingleVideoFilterArgAcrossParams(videoStream, filtersToApply, addIfMissing) {
        const rawFilters = (filtersToApply || []).map((x) => String(x || '').trim()).filter((x) => x);
        if (rawFilters.length === 0) return { changed: false, reason: 'no-filters' };

        const ep = videoStream ? videoStream.EncodingParameters : null;
        const ap = videoStream ? videoStream.AdditionalParameters : null;
        if (!ep && !ap) return { changed: false, reason: 'no-param-lists' };

        const isVideoFilterFlag = (t) => {
            const s = String(t || '').trim();
            return s === '-vf' || s === '-filter:v' || s === '-filter:v:0';
        };

        const collectFilterChains = (list) => {
            const chains = [];
            const count = listCount(list);
            if (count === null) return chains;
            for (let i = 0; i < count - 1; i++) {
                const t = safeTokenString(list[i]);
                if (!isVideoFilterFlag(t)) continue;
                const v = safeTokenString(list[i + 1]);
                if (v) chains.push(String(v).trim());
                i++;
            }
            return chains;
        };

        const removeAllVideoFilterArgs = (list) => {
            const count0 = listCount(list);
            if (count0 === null) return false;
            let removed = false;
            let i = 0;
            while (i < listCount(list) - 1) {
                const t = safeTokenString(list[i]);
                if (!isVideoFilterFlag(t)) {
                    i++;
                    continue;
                }
                if (listRemoveAt(list, i + 1)) removed = true;
                if (listRemoveAt(list, i)) removed = true;
                continue;
            }
            return removed;
        };

        const existingChains = [...collectFilterChains(ep), ...collectFilterChains(ap)].filter((x) => x);

        if (!addIfMissing && existingChains.length === 0) {
            return { changed: false, reason: 'no-existing-filter-args', before: '', after: '' };
        }

        const before = existingChains.join(' | ');

        // If our desired chain contains hwdownload/hwupload, we must preserve ordering and duplicates
        // (eg: format=p010le may be needed before and after CPU filters). Avoid splitting/deduping in this case.
        const preserveOrderAndDuplicates = rawFilters.some(
            (f) => f.indexOf('hwdownload') >= 0 || f.indexOf('hwupload') >= 0
        );
        if (preserveOrderAndDuplicates) {
            const after = rawFilters.join(',');
            const removedEp = removeAllVideoFilterArgs(ep);
            const removedAp = removeAllVideoFilterArgs(ap);

            const target = ep || ap;
            if (!target) return { changed: false, reason: 'no-target-list', before, after: '' };

            listAdd(target, '-filter:v:0');
            listAdd(target, after);

            const changed = removedEp || removedAp || String(before || '').trim() !== String(after || '').trim();
            return { changed, reason: 'replaced-preserve-order', before, after };
        }

        const partsToApply = flattenFilterExpressions(rawFilters);
        const existingParts = flattenFilterExpressions(existingChains);

        let mergedParts = [];
        if (existingParts.length) {
            const seen = {};
            for (let i = 0; i < existingParts.length; i++) {
                const p = existingParts[i];
                if (!p || seen[p]) continue;
                seen[p] = true;
                mergedParts.push(p);
            }
        }

        const isFormatOnlyScaleQsv = (p) => p === 'scale_qsv=format=p010le' || p === 'scale_qsv=format=nv12';
        const hasSeparateQsvPasses = partsToApply.filter((p) => p.startsWith('vpp_qsv=')).length > 1;
        if (hasSeparateQsvPasses) {
            mergedParts = mergedParts.filter((p) => !p.startsWith('vpp_qsv=') && !isFormatOnlyScaleQsv(p));
        }

        for (let i = 0; i < partsToApply.length; i++) {
            const desired = partsToApply[i];
            if (!desired) continue;

            if (desired.startsWith('vpp_qsv=') && !hasSeparateQsvPasses) {
                const vppIndex = mergedParts.findIndex((p) => p.startsWith('vpp_qsv='));
                if (vppIndex >= 0) {
                    mergedParts[vppIndex] = mergeVppQsv(mergedParts[vppIndex], desired);
                    continue;
                }
                const scaleIndex = mergedParts.findIndex((p) => isFormatOnlyScaleQsv(p));
                if (scaleIndex >= 0) {
                    mergedParts[scaleIndex] = desired;
                    continue;
                }
            }

            if (mergedParts.indexOf(desired) < 0) mergedParts.push(desired);
        }

        const after = ffmpegHelpers.mergeFilters(mergedParts);

        const removedEp = removeAllVideoFilterArgs(ep);
        const removedAp = removeAllVideoFilterArgs(ap);

        const target = ep || ap;
        if (!target) return { changed: false, reason: 'no-target-list', before, after: '' };

        listAdd(target, '-filter:v:0');
        listAdd(target, after);

        const changed = removedEp || removedAp || String(before || '').trim() !== String(after || '').trim();
        return { changed, reason: existingChains.length ? 'merged-and-deduped' : 'added-filter-arg', before, after };
    }

    function preventQsvPixFmtDoubleFilter(videoStream, hwEncoder, targetBitDepth, filtersToApply) {
        if (!videoStream || hwEncoder !== 'qsv' || !(targetBitDepth >= 10))
            return { changed: false, reason: 'not-qsv-10bit' };

        // Only remove -pix_fmt if our computed filters already force p010le (so we still get 10-bit surfaces).
        const filterSig = flattenFilterExpressions(filtersToApply).join(',').toLowerCase();
        if (filterSig.indexOf('p010le') < 0) return { changed: false, reason: 'filters-not-forcing-p010le' };

        try {
            const pixFmtPred = (t) => t === '-pix_fmt' || t.startsWith('-pix_fmt:') || t.startsWith('-pix_fmt:v');
            const r1 = removeArgWithValue(videoStream.EncodingParameters, pixFmtPred);
            const r2 = removeArgWithValue(videoStream.AdditionalParameters, pixFmtPred);

            let changed = r1.removed || r2.removed;

            if (changed) {
                Variables.removed_pix_fmt_for_qsv = true;
                Logger.WLog(
                    'Removed -pix_fmt from QSV encoder args; filters already force p010le so this prevents Builder injecting a second -filter:v:0 scale_qsv=format=p010le'
                );
            }

            // Ensure we still request a 10-bit HEVC profile when targeting 10-bit output.
            const encSig = (
                asJoinedString(videoStream.EncodingParameters) +
                ' ' +
                asJoinedString(videoStream.Codec)
            ).toLowerCase();
            const isHevcQsv = encSig.indexOf('hevc_qsv') >= 0;
            if (isHevcQsv) {
                const ep = videoStream.EncodingParameters;
                const profilePred = (t) => t === '-profile' || t.startsWith('-profile:') || t.startsWith('-profile:v');
                if (listCount(ep) !== null) {
                    const addedProfile = ensureArgWithValue(ep, '-profile:v:0', 'main10', profilePred);
                    if (addedProfile) {
                        Variables.applied_qsv_profile = 'main10';
                        Logger.ILog('Applied QSV profile: -profile:v:0 main10');
                        changed = true;
                    }
                }
            }

            return { changed, reason: changed ? 'removed-pix_fmt' : 'no-change' };
        } catch (err) {
            return { changed: false, reason: 'error', error: String(err) };
        }
    }

    function addVideoFilter(videoStream, filter) {
        if (!filter) return null;
        // Prefer Filter (singular) - this is what the Builder checks for pixel format conversion.
        // If Filter has content, the Builder may skip adding its own scale_qsv filter.
        if (tryAppendFilterToBuilderList(videoStream, 'Filter', filter)) return 'Filter';
        // Filters (plural) is often null in FFmpeg Builder; try it second.
        if (tryAppendFilterToBuilderList(videoStream, 'Filters', filter)) return 'Filters';
        // OptionalFilter is not reliably applied in all builder modes; prefer it last.
        if (tryAppendFilterToBuilderList(videoStream, 'OptionalFilter', filter)) return 'OptionalFilter';
        return null;
    }

    function removeScaleQsvFormatFilters(videoStream) {
        // The Video Encode Advanced node adds `scale_qsv=format=p010le` (or nv12) to the video stream's
        // filter properties when 10-bit output is selected. This causes a duplicate `-filter:v:0` argument
        // when we also add our vpp_qsv filter. Remove any format-only scale_qsv filters so ours takes precedence.
        const isFormatOnlyScaleQsv = (s) => {
            const t = String(s || '')
                .trim()
                .toLowerCase();
            return t === 'scale_qsv=format=p010le' || t === 'scale_qsv=format=nv12';
        };

        let removed = 0;
        const propNames = ['Filter', 'Filters', 'OptionalFilter'];

        for (const propName of propNames) {
            try {
                const current = videoStream[propName];
                if (!current) continue;

                // Handle string property (single filter chain)
                if (typeof current === 'string') {
                    const parts = current
                        .split(',')
                        .map((x) => x.trim())
                        .filter((x) => x && !isFormatOnlyScaleQsv(x));
                    const newValue = parts.join(',');
                    if (newValue !== current) {
                        videoStream[propName] = newValue || null;
                        removed++;
                        Logger.ILog(`Removed scale_qsv format filter from video.${propName}`);
                    }
                    continue;
                }

                // Handle list/array property
                const count = listCount(current);
                if (count === null) continue;

                let i = 0;
                while (i < listCount(current)) {
                    const item = safeTokenString(current[i]);
                    if (isFormatOnlyScaleQsv(item)) {
                        if (listRemoveAt(current, i)) {
                            removed++;
                            Logger.ILog(`Removed scale_qsv format filter from video.${propName}[${i}]`);
                            continue;
                        }
                    }
                    i++;
                }
            } catch (err) {
                Logger.DLog(`Error checking video.${propName} for scale_qsv: ${err}`);
            }
        }

        return removed;
    }

    function getCfrRateForMpDecimate(sourceFps) {
        const fps = parseFloat(sourceFps || 0) || 0;

        // Common case: 24p content stored as 60p with duplicates.
        if (fps >= 48) return '24000/1001';

        const near = (v, target, eps) => Math.abs(v - target) <= (eps || 0.05);
        if (near(fps, 23.976, 0.06) || near(fps, 23.98, 0.06) || near(fps, 24.0, 0.06)) return '24000/1001';
        if (near(fps, 25.0, 0.06)) return '25';
        if (near(fps, 29.97, 0.08) || near(fps, 30.0, 0.08)) return '30000/1001';
        if (near(fps, 50.0, 0.1)) return '50';
        if (near(fps, 59.94, 0.1) || near(fps, 60.0, 0.1)) return '60000/1001';

        // Default for animation workflows.
        return '24000/1001';
    }

    function ensureCfrFramingInEncodingParameters(videoStream, outputRate) {
        try {
            const ep = videoStream ? videoStream.EncodingParameters : null;
            const ap = videoStream ? videoStream.AdditionalParameters : null;
            if (!ep && !ap) return { changed: false, reason: 'no-param-lists' };

            const isVsyncFlag = (t) => {
                const s = String(t || '')
                    .trim()
                    .toLowerCase();
                return s === '-vsync' || s.startsWith('-vsync:');
            };
            const isFpsModeFlag = (t) => {
                const s = String(t || '')
                    .trim()
                    .toLowerCase();
                return s === '-fps_mode' || s.startsWith('-fps_mode:');
            };
            const isRFlag = (t) => {
                const s = String(t || '')
                    .trim()
                    .toLowerCase();
                return s === '-r' || s.startsWith('-r:');
            };

            const r1 = removeArgWithValue(ep, isVsyncFlag);
            const r2 = removeArgWithValue(ap, isVsyncFlag);
            const r3 = removeArgWithValue(ep, isFpsModeFlag);
            const r4 = removeArgWithValue(ap, isFpsModeFlag);
            const r5 = removeArgWithValue(ep, isRFlag);
            const r6 = removeArgWithValue(ap, isRFlag);

            const target = ep || ap;
            if (!target) return { changed: false, reason: 'no-target-list' };

            listAdd(target, '-fps_mode');
            listAdd(target, 'cfr');

            if (outputRate) {
                listAdd(target, '-r');
                listAdd(target, String(outputRate));
            }

            const removedAny = r1.removed || r2.removed || r3.removed || r4.removed || r5.removed || r6.removed;
            const changed = removedAny || true; // always adds fps_mode cfr (+ optional -r)
            return { changed, reason: removedAny ? 'replaced-existing' : 'added' };
        } catch (err) {
            return { changed: false, reason: 'error', error: String(err) };
        }
    }

    function detectHardwareFramesLikely(videoStream) {
        try {
            const tokens = [
                ...toEnumerableArray(videoStream.EncodingParameters, 5000).map(safeTokenString),
                ...toEnumerableArray(videoStream.AdditionalParameters, 5000).map(safeTokenString)
            ]
                .map((x) => String(x || '').trim())
                .filter((x) => x);

            for (let i = 0; i < tokens.length - 1; i++) {
                const t = tokens[i].toLowerCase();
                const n = (tokens[i + 1] || '').toLowerCase();
                if (t === '-hwaccel_output_format' && (n === 'qsv' || n === 'vaapi' || n === 'cuda' || n === 'd3d11va'))
                    return true;
                if (t === '-hwaccel' && (n === 'qsv' || n === 'vaapi' || n === 'cuda' || n === 'd3d11va')) return true;
            }

            const sig = tokens.join(' ').toLowerCase();
            if (
                sig.includes('init_hw_device') ||
                sig.includes('filter_hw_device') ||
                sig.includes('hwupload') ||
                sig.includes('hwmap')
            )
                return true;
        } catch (err) {}
        return false;
    }

    function parseProgressFrameCount(outputText) {
        const text = String(outputText || '');
        const re = /(?:^|\n)frame=(\d+)(?:\n|$)/g;
        let m;
        let last = null;
        while ((m = re.exec(text)) !== null) last = parseInt(m[1]) || 0;
        return last;
    }

    function measureFramesForSegment(ffmpegPath, inputFile, ssSeconds, sampleSeconds, vf) {
        const args = [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-progress',
            'pipe:1',
            '-ss',
            String(ssSeconds),
            '-i',
            inputFile,
            '-an',
            '-sn',
            '-t',
            String(sampleSeconds)
        ];
        if (vf) {
            args.push('-vf');
            args.push(vf);
        }
        args.push('-f');
        args.push('null');
        args.push('-');

        const result = helpers.executeSilently(ffmpegPath, args, 180);

        if (!result || result.exitCode !== 0) return null;
        const combined = (result.standardOutput || '') + '\n' + (result.standardError || '');
        const frames = parseProgressFrameCount(combined);
        if (!frames || frames <= 0) return null;
        return frames;
    }

    function shouldEnableMpDecimateAuto(ffmpegPath, inputFile, durationSeconds, sourceFps, year, isAnimation) {
        if (!isAnimation) return { enable: false, reason: 'not-animation' };

        // High-FPS anime encodes (59.94/60) are common and often contain lots of duplicates (24p content in a 60p stream).
        if (sourceFps && sourceFps >= 48) return { enable: true, reason: 'high-fps' };

        // Older animation tends to have more repeats/holds; probe to avoid unnecessary mpdecimate (and any CFR retiming) for negligible gains.
        if (!ffmpegPath || !inputFile) return { enable: false, reason: 'no-probe' };

        const sampleSeconds = 12;
        let ss = 0;
        if (durationSeconds && durationSeconds > sampleSeconds + 40) {
            ss = Math.min(300, Math.max(30, Math.floor(durationSeconds * 0.25)));
        }

        const baseFrames = measureFramesForSegment(ffmpegPath, inputFile, ss, sampleSeconds, null);
        const decFrames = measureFramesForSegment(ffmpegPath, inputFile, ss, sampleSeconds, mpDecimateFilter);
        if (!baseFrames || !decFrames) return { enable: false, reason: 'probe-failed' };

        const dropRatio = 1 - decFrames / baseFrames;
        Variables['mpdecimate_probe_ss'] = ss;
        Variables['mpdecimate_probe_seconds'] = sampleSeconds;
        Variables['mpdecimate_probe_base_frames'] = baseFrames;
        Variables['mpdecimate_probe_dec_frames'] = decFrames;
        Variables['mpdecimate_probe_drop_ratio'] = Math.round(dropRatio * 1000) / 1000;

        // Enable when we save a meaningful number of frames (helps compression) without forcing VFR for negligible gains.
        const threshold = year <= 2010 ? 0.05 : 0.08;
        return dropRatio >= threshold
            ? { enable: true, reason: `probe-drop>=${threshold}` }
            : { enable: false, reason: `probe-drop<${threshold}` };
    }

    function buildMpDecimateFilter(force) {
        if (force === null || force === undefined) return 'mpdecimate';
        if (force === true || force === 1 || force === '1' || String(force).toLowerCase() === 'true')
            return 'mpdecimate';

        const s = String(force).trim();
        if (!s) return 'mpdecimate';
        const lower = s.toLowerCase();
        if (lower === 'mpdecimate') return 'mpdecimate';
        if (lower.startsWith('mpdecimate=')) return s;
        if (lower.startsWith('mpdecimate:')) return s;
        return 'mpdecimate=' + s;
    }

    function shouldAddSetPtsAfterMpDecimate(mpDecimateExpression) {
        const s = String(mpDecimateExpression || '').toLowerCase();
        // If the user already provided setpts, don't add another.
        if (s.indexOf('setpts=') >= 0) return false;
        return true;
    }

    function ensureUploadFormatBeforeHwUpload(filterChain, uploadFormat) {
        const s = String(filterChain || '').trim();
        if (!s) return s;
        if (s.indexOf('hwupload') < 0) return s;

        const fmt = `format=${uploadFormat}`;

        // If the filter already has format=XYZ immediately before hwupload, keep it.
        // (We only ensure the *presence* of the correct format before hwupload.)
        if (s.indexOf(`${fmt},hwupload`) >= 0) return s;
        if (s.indexOf(`${fmt},hwupload=`) >= 0) return s;

        // Insert right before the first hwupload occurrence.
        // Works for both '...,hwupload' and '...,hwupload=...'
        return s.replace(',hwupload=', `,${fmt},hwupload=`).replace(',hwupload', `,${fmt},hwupload`);
    }

    function hasCrop(videoStream) {
        try {
            return !!(videoStream.Crop && (videoStream.Crop.Width > 0 || videoStream.Crop.Height > 0));
        } catch (err) {
            return false;
        }
    }

    function detectInterlacedWithIdet(ffmpegPath, inputFile, durationSeconds) {
        const framesPerSample = 250;
        const timeSamples = [];

        // Prefer a few different points to avoid false negatives.
        if (durationSeconds && durationSeconds > 0) {
            const maxStart = Math.max(0, durationSeconds - 12);
            timeSamples.push(Math.min(60, maxStart));
            timeSamples.push(Math.min(maxStart, Math.floor(durationSeconds * 0.5)));
            timeSamples.push(Math.min(maxStart, Math.floor(durationSeconds * 0.9)));
        } else {
            timeSamples.push(60);
            timeSamples.push(300);
            timeSamples.push(600);
        }

        let tff = 0;
        let bff = 0;
        let progressive = 0;
        let undetermined = 0;

        for (let i = 0; i < timeSamples.length; i++) {
            const ss = timeSamples[i];

            const result = helpers.executeSilently(
                ffmpegPath,
                [
                    '-hide_banner',
                    '-nostats',
                    '-ss',
                    String(ss),
                    '-i',
                    inputFile,
                    '-an',
                    '-sn',
                    '-vf',
                    'idet',
                    '-frames:v',
                    String(framesPerSample),
                    '-f',
                    'null',
                    '-'
                ],
                300
            );

            const output = (result.standardError || '') + '\n' + (result.standardOutput || '');
            // FFmpeg can print an empty result before filter reconfiguration.
            const pattern =
                /Multi frame detection:\s*TFF:\s*(\d+)\s*BFF:\s*(\d+)\s*Progressive:\s*(\d+)\s*Undetermined:\s*(\d+)/gi;
            let match;
            let best = null;
            let bestTotal = 0;
            while ((match = pattern.exec(output)) !== null) {
                const counts = [parseInt(match[1]), parseInt(match[2]), parseInt(match[3]), parseInt(match[4])];
                const count = counts[0] + counts[1] + counts[2] + counts[3];
                if (count > bestTotal) {
                    best = counts;
                    bestTotal = count;
                }
            }
            if (result.exitCode === 0 && best) {
                tff += best[0];
                bff += best[1];
                progressive += best[2];
                undetermined += best[3];
            }
        }

        const total = tff + bff + progressive + undetermined;
        if (total <= 0) return { interlaced: false, reason: 'idet-no-data', tff, bff, progressive, undetermined };

        const interlacedFrames = tff + bff;
        // Conservative: require at least 50 interlaced frames and at least 15% of samples.
        const interlaced = interlacedFrames >= 50 && interlacedFrames / total >= 0.15;
        const confirmedProgressive = !interlaced && progressive >= 500 && progressive / total >= 0.9;
        return { interlaced, confirmedProgressive, reason: 'idet', tff, bff, progressive, undetermined };
    }

    const fileVar = Variables.file;
    const videoMetadata = Variables.VideoMetadata;
    const viVar = Variables.vi;
    const videoVar = Variables['video'];

    const workingFile = (fileVar && fileVar.FullName) || Flow.WorkingFile;
    const filenameYear = extractYearFromFilename(workingFile);
    const year = (videoMetadata && videoMetadata.Year) || filenameYear || 2012;
    if (!(videoMetadata && videoMetadata.Year) && filenameYear) {
        Logger.ILog(`Year extracted from filename: ${filenameYear}`);
    }
    const genres = toEnumerableArray(videoMetadata && videoMetadata.Genres, 100);

    // Override variables (set these in upstream nodes to force specific filter values)
    const forceVppQsv = Variables.vpp_qsv; // e.g., "50" (Intel QSV vpp denoise, 0-100)
    const forceHqdn3d = safeString(Variables.hqdn3d).trim(); // e.g., "2:2:6:6" (CPU)
    const forceMpDecimateValue = Variables.mpdecimate; // e.g., "hi=768:lo=320:frac=0.33" or "mpdecimate=hi=..."
    const mpDecimateFilter = buildMpDecimateFilter(forceMpDecimateValue);

    const ffmpeg = Variables.FfmpegBuilderModel;
    if (!ffmpeg) {
        Logger.ELog('FFMPEG Builder variable not found');
        return -1;
    }

    // Some files contain attached pictures (cover.jpg/folder.jpg/logo.png) which FFmpeg Builder exposes as extra
    // video streams. Unscoped encoder options (eg `-bf 7`) can unintentionally apply to those streams and break
    // the encode (eg MJPEG does not support B-frames). When multiple output video streams exist, we must scope
    // encoder tuning options to the primary video stream only.
    const allVideoStreams = toEnumerableArray(ffmpeg.VideoStreams, 50);
    let activeVideoStreamCount = 0;
    for (let i = 0; i < allVideoStreams.length; i++) {
        const s = allVideoStreams[i];
        if (!s || s.Deleted) continue;
        activeVideoStreamCount++;
    }
    const hasMultipleOutputVideoStreams = activeVideoStreamCount > 1;
    Variables.output_video_stream_count = activeVideoStreamCount;

    const video = ffmpeg.VideoStreams[0];
    if (!video) {
        Logger.ELog('FFMPEG Builder no video stream found');
        return -1;
    }

    // Get video info for bitrate detection
    const videoInfo = (viVar && viVar.VideoInfo) || ffmpeg.VideoInfo;
    const vs0 = videoInfo && videoInfo.VideoStreams && videoInfo.VideoStreams[0];
    const sourceBitrateKbps = normalizeBitrateToKbps((videoInfo && videoInfo.Bitrate) || 0);
    const duration =
        helpers.parseDurationSeconds(videoVar && videoVar.Duration) ||
        helpers.parseDurationSeconds(vs0 && vs0.Duration);
    const sourceFps = (vs0 && vs0.FramesPerSecond) || 0;
    const fileSizeMB = fileVar && fileVar.Orig && fileVar.Orig.Size ? fileVar.Orig.Size / (1024 * 1024) : 0;

    // Detect if content is likely a modern restoration/remaster of old content
    // High bitrate (>15 Mbps) + old year (pre-2000) = probably restored from film
    const estimatedBitrateKbps = fileSizeMB > 0 && duration > 0 ? (fileSizeMB * 8 * 1024) / duration : 0;
    const bitrateKbps = sourceBitrateKbps > 0 ? sourceBitrateKbps : estimatedBitrateKbps;
    const isHighBitrate = bitrateKbps > 15000; // >15 Mbps
    const isVeryHighBitrate = bitrateKbps > 25000; // >25 Mbps (Blu-ray quality)
    const isRestoredContent = year <= 2000 && (isHighBitrate || isVeryHighBitrate);

    // Content type detection
    const isAnimation = genres !== null && (genres.indexOf('Animation') >= 0 || genres.indexOf('Anime') >= 0);
    const isDocumentary = genres !== null && genres.indexOf('Documentary') >= 0;
    const isHorror = genres !== null && (genres.indexOf('Horror') >= 0 || genres.indexOf('Thriller') >= 0);
    const isOldCelAnimation = isAnimation && year <= 1995; // Cel animation era (hand-drawn on film)

    // Detect encoder type (best-effort) so we can avoid breaking hardware pipelines
    const hwEncoder = detectHardwareEncoder(video);
    const isHardwareEncode = !!hwEncoder;
    Variables.detected_hw_encoder = hwEncoder || 'none';
    const hwFramesLikely = detectHardwareFramesLikely(video);
    Variables.hw_frames_likely = hwFramesLikely;
    let addedHardwareOnlyFilters = false; // eg: vpp_qsv / deinterlace_qsv implies HW frames in filtergraph
    const targetBitDepth = detectTargetBitDepth(video);
    Variables.target_bit_depth = targetBitDepth;

    const denoiseMode = normalizeDenoiseMode(
        firstDefinedVariableString(['CleaningFilters.DenoiseMode', 'DenoiseMode'], safeString(DenoiseMode))
    );
    Variables.denoise_mode = denoiseMode;

    // If the user explicitly sets hqdn3d, treat it as an intent to run CPU filters even in hardware encode mode.
    // This is especially useful for "QSV encode + CPU filter detour" hybrid pipelines.
    if (forceHqdn3d || denoiseMode === 'cpu' || denoiseMode === 'both') {
        if (!UseCPUFilters) {
            UseCPUFilters = true;
            Variables.cleaningfilters_auto_use_cpu_filters = true;
            Logger.ILog('DenoiseMode/override requires CPU filters; enabling CPU filters');
        }
        if (isHardwareEncode && !AllowCpuFiltersWithHardwareEncode) {
            AllowCpuFiltersWithHardwareEncode = true;
            Variables.cleaningfilters_auto_allow_cpu_filters_with_hw_encode = true;
            Logger.WLog('DenoiseMode/override requires CPU filters with hardware encode (hybrid pipeline)');
        }
    }

    // If the user selected a 10-bit QSV HEVC encoder preset, keep (or add) the Main10 profile.
    // This is especially important when hybrid CPU detours are used, since any accidental nv12 hop can push the pipeline back to 8-bit.
    if (hwEncoder === 'qsv' && targetBitDepth >= 10) {
        try {
            const encSig = (asJoinedString(video.EncodingParameters) + ' ' + asJoinedString(video.Codec)).toLowerCase();
            const isHevcQsv = encSig.indexOf('hevc_qsv') >= 0;
            if (isHevcQsv && listCount(video.EncodingParameters) !== null) {
                const profilePred = (t) => t === '-profile' || t.startsWith('-profile:') || t.startsWith('-profile:v');
                const addedProfile = ensureArgWithValue(
                    video.EncodingParameters,
                    '-profile:v:0',
                    'main10',
                    profilePred
                );
                if (addedProfile) {
                    Variables.applied_qsv_profile = 'main10';
                    Logger.ILog('Ensured QSV profile: -profile:v:0 main10');
                }
            }
        } catch (err) {
            Logger.DLog(`Unable to ensure QSV Main10 profile: ${err}`);
        }
    }
    const sourceBits = (vs0 && vs0.Bits) || (vs0 && vs0.Is10Bit ? 10 : 0);
    Variables.source_bit_depth = sourceBits || 'unknown';
    const isHDR = (videoVar && videoVar.HDR) || (vs0 && vs0.HDR) || false;
    const isDolbyVision = (vs0 && vs0.DolbyVision) || false;
    Variables.is_hdr = isHDR;
    Variables.is_dolby_vision = isDolbyVision;

    // Optional overrides via upstream variables
    const skipBandingFix = truthy(Variables.SkipBandingFix);
    const forceDeband = truthy(Variables.ForceDeband);

    if (!hwEncoder) {
        const sig = [
            asJoinedString(video.EncodingParameters),
            asJoinedString(video.AdditionalParameters),
            asJoinedString(video.Codec)
        ]
            .join(' ')
            .trim();
        if (sig) Logger.DLog(`Hardware encoder detection signature (first 200 chars): ${sig.substring(0, 200)}`);
    }

    if (isHardwareEncode && UseCPUFilters && !AllowCpuFiltersWithHardwareEncode) {
        Logger.WLog(
            `Hardware encoder detected (${hwEncoder}); ignoring UseCPUFilters to avoid filter pipeline failures.`
        );
        UseCPUFilters = false;
    }

    // Log detection results
    Logger.ILog(
        `Content: ${year}, genres: ${genres.join(', ')}, bitrate=${Math.round(bitrateKbps / 1000)}Mbps, encoder=${hwEncoder || 'cpu'}, sourceBits=${sourceBits || 'unk'}, HDR=${isHDR}, DoVi=${isDolbyVision}`
    );
    if (isRestoredContent) {
        Logger.ILog(`Detected restored content (high bitrate old content)`);
    }
    if (isOldCelAnimation) {
        Logger.ILog(`Detected old cel animation (${year}) - will apply stronger grain removal`);
    }

    /**
     * FILTER STRATEGY
     * ===============
     *
     * This script tries to detect hardware encoders from FFmpeg Builder stream parameters:
     *   - QSV:   *_qsv / qsv
     *   - VAAPI: *_vaapi / vaapi
     *   - NVENC: *_nvenc / nvenc
     *   - AMF:   *_amf / amf
     *
     * If a hardware encoder is detected, CPU filters are skipped by default (they often break when the runner uses
     * hardware frames via `-hwaccel_output_format`). You can override this with AllowCpuFiltersWithHardwareEncode.
     *
     * DENOISE:
     *   - CPU: hqdn3d (plus optional deband/gradfun)
     *   - QSV: vpp_qsv=denoise=XX (0-100)
     *
     * IMPORTANT: Do not use video.Denoise for QSV. In current FileFlows runners it maps to CPU hqdn3d which fails
     * when decoding to QSV surfaces.
     *
     * DENOISE LEVELS (0-100 normalized scale):
     *   - Documentary/Horror: 10-15 (preserve grain for atmosphere)
     *   - Old cel animation (restored): 75-90 (aggressive grain removal)
     *   - Old cel animation (normal): 45-60
     *   - Modern animation: 15-25
     *   - Old live action: 30-50
     *   - Modern live action: 10-20
     *   - Very modern (2019+): 0 (skip)
     *
     * MAPPINGS:
     *   - QSV: Level 0-100 -> denoise 0-100
     *   - CPU: Level 0-100 -> hqdn3d spatial 0-8, temporal 0-16
     */

    // ===== CALCULATE DENOISE LEVEL =====
    let denoiseLevel = 0; // 0 = none, 100 = maximum

    if (!SkipDenoise) {
        if (isDocumentary || isHorror) {
            // Preserve grain for atmosphere - minimal denoising
            if (year <= 2000) {
                denoiseLevel = 15;
            } else if (year <= 2010) {
                denoiseLevel = 10;
            }
            // Modern: skip to preserve intentional grain
        } else if (isAnimation) {
            if (isOldCelAnimation && (AggressiveCompression || isRestoredContent)) {
                // AGGRESSIVE: Old cel animation restored at high bitrate
                if (year <= 1980) {
                    denoiseLevel = 90; // Very strong for 70s animation
                } else {
                    denoiseLevel = 75; // Strong for 80s-early 90s
                }
                Logger.ILog(`Using aggressive denoise for restored cel animation`);
            } else if (year <= 1985) {
                denoiseLevel = 60;
            } else if (year <= 1995) {
                denoiseLevel = 45;
            } else if (year <= 2005) {
                denoiseLevel = 25;
            } else if (year <= 2015) {
                denoiseLevel = 15;
            }
            // 2016+: Skip
        } else {
            // Live action films
            if (year <= 1985) {
                denoiseLevel = 50;
            } else if (year <= 1995) {
                denoiseLevel = 40;
            } else if (year <= 2005) {
                denoiseLevel = 30;
            } else if (year <= 2012) {
                denoiseLevel = 20;
            } else if (year <= 2018) {
                denoiseLevel = 10;
            }
            // 2019+: Skip
        }
    }

    // ===== NOISE PROBE + NoiseRetention LOGIC =====
    // NoiseRetention (1-10): 1=aggressive denoise, 10=keep all noise
    // This new approach:
    // 1. Always probes noise (unless SkipDenoise)
    // 2. Uses NoiseRetention to modulate denoise strength
    // 3. Bypasses denoise entirely if no significant noise detected and NoiseRetention is high
    // 4. Animation tolerates more aggressive denoise than live-action
    let denoiseLevelBase = denoiseLevel;
    Variables['denoiseLevel_base'] = denoiseLevelBase;
    Variables.NoiseRetention = NoiseRetention;

    let noiseScore = null;
    let skipDenoiseDueToLowNoise = false;

    if (AutoNoiseDenoise && !SkipDenoise && !forceVppQsv && !forceHqdn3d) {
        try {
            const ffmpegPath = Flow.GetToolPath('FFmpeg') || Flow.GetToolPath('ffmpeg') || Variables.ffmpeg;
            const inputFile =
                (fileVar && fileVar.Orig && fileVar.Orig.FullName) || (fileVar && fileVar.FullName) || Flow.WorkingFile;

            if (ffmpegPath && inputFile) {
                const framesPerSample =
                    parseInt(Variables['NoiseProbe.FramesPerSample'], 10) ||
                    parseInt(Variables.NoiseProbeFramesPerSample, 10) ||
                    180;
                const timeoutSeconds =
                    parseInt(Variables['NoiseProbe.TimeoutSeconds'], 10) ||
                    parseInt(Variables.NoiseProbeTimeoutSeconds, 10) ||
                    300;

                const probe = helpers.probeTemporalNoiseScore(ffmpegPath, inputFile, duration, {
                    framesPerSample: framesPerSample,
                    timeoutSeconds: timeoutSeconds
                });

                Variables.noise_probe_ok = !!(probe && probe.ok);
                Variables.noise_probe_reason = probe ? probe.reason : 'no-probe';
                Variables.noise_probe_offsets = probe && probe.offsets ? safeTokenString(probe.offsets.join(',')) : '';
                Variables.noise_probe_samples =
                    probe && probe.samples ? safeTokenString(probe.samples.map((x) => String(x)).join(',')) : '';

                if (probe && probe.ok && probe.score !== null && probe.score !== undefined && !isNaN(probe.score)) {
                    noiseScore = Math.round(parseFloat(probe.score) * 1000) / 1000;
                    Variables.noise_probe_score = noiseScore;

                    // NoiseRetention-based logic:
                    // - Lower NoiseRetention (1-3) = aggressive denoise, even at low noise scores
                    // - Higher NoiseRetention (7-10) = preserve noise, only denoise if severe
                    // - noiseScore thresholds: <2.0=low noise, 2.0-3.5=moderate, >3.5=high noise

                    // Threshold below which we consider "no significant noise" depends on NoiseRetention
                    // At NoiseRetention=10, threshold=3.5 (only denoise heavy noise)
                    // At NoiseRetention=1, threshold=0.5 (always denoise if any noise detected)
                    const noiseThreshold = 0.5 + (NoiseRetention - 1) * 0.33;
                    Variables.noise_threshold = noiseThreshold;

                    if (noiseScore < noiseThreshold) {
                        skipDenoiseDueToLowNoise = true;
                        Logger.ILog(
                            `Noise probe: score=${noiseScore} below threshold ${noiseThreshold.toFixed(1)} (NoiseRetention=${NoiseRetention}). Bypassing denoise.`
                        );
                    } else {
                        // Calculate denoise strength based on noise score and NoiseRetention
                        // Base formula: map noise score (0-6+) to denoise level (0-100)
                        // Then modulate by inverse of NoiseRetention (1=max denoise, 10=min denoise)
                        const noiseIntensityFactor = Math.min(1.0, noiseScore / 5.0); // 0-1 based on noise
                        const retentionFactor = (11 - NoiseRetention) / 10; // 1.0 at retention=1, 0.1 at retention=10

                        // Animation can tolerate more aggressive denoise (1.2x multiplier)
                        const contentFactor = isAnimation ? 1.2 : 1.0;

                        // Combine factors to get final denoise level (0-100)
                        let computedDenoise = Math.round(noiseIntensityFactor * retentionFactor * contentFactor * 80);

                        // Apply year-based baseline for very old content
                        if (year && year <= 1990 && AggressiveCompression) {
                            computedDenoise = Math.max(computedDenoise, 40);
                        }

                        // Documentary/Horror preserve some grain for atmosphere
                        if (isDocumentary || isHorror) {
                            computedDenoise = Math.min(computedDenoise, 30);
                        }

                        computedDenoise = clampNumber(computedDenoise, 0, 100);

                        Logger.ILog(
                            `Noise probe: score=${noiseScore} (threshold=${noiseThreshold.toFixed(1)}), NoiseRetention=${NoiseRetention}, content=${isAnimation ? 'animation' : 'live-action'}`
                        );
                        Logger.ILog(
                            `Computed denoise: ${computedDenoise}% (intensity=${noiseIntensityFactor.toFixed(2)}, retention=${retentionFactor.toFixed(2)}, content=${contentFactor})`
                        );

                        // Replace heuristic level with probe-based level
                        denoiseLevel = computedDenoise;
                        Variables.noise_probe_computed_level = computedDenoise;
                    }
                } else {
                    Logger.WLog(
                        `Noise probe enabled but no usable samples (${Variables.noise_probe_reason}). Using heuristic denoise.`
                    );
                }
            } else {
                Variables.noise_probe_ok = false;
                Variables.noise_probe_reason = 'missing-ffmpeg-or-input';
                Logger.WLog('Noise probe enabled but ffmpeg path or input file missing; using heuristic denoise');
            }
        } catch (err) {
            Variables.noise_probe_ok = false;
            Variables.noise_probe_reason = 'error:' + String(err);
            Logger.WLog('Noise probe failed: ' + String(err) + '; using heuristic denoise');
        }
    } else {
        Variables.noise_probe_ok = false;
        Variables.noise_probe_reason = SkipDenoise ? 'SkipDenoise=true' : 'forced-filter-mode';
    }

    // If no significant noise detected, force skip denoise
    if (skipDenoiseDueToLowNoise) {
        denoiseLevel = 0;
        Variables.denoiseLevel = 0;
        Variables.denoise_skipped_reason = 'low-noise-detected';
    }

    // ===== MANUAL DENOISE CONTROL (Variables) =====
    // Useful for "more compression" without changing encoder presets:
    // - CleaningFilters.DenoiseBoost: +/- level added after heuristics + (optional) noise probe
    // - CleaningFilters.DenoiseMin / DenoiseMax: clamps final denoise decision
    const denoiseBoost = Math.round(
        firstDefinedVariableNumber(['CleaningFilters.DenoiseBoost', 'CleaningFilters.DenoiseBoostPercent'], 0) || 0
    );
    const denoiseMinRaw = firstDefinedVariableString(['CleaningFilters.DenoiseMin'], '');
    const denoiseMaxRaw = firstDefinedVariableString(['CleaningFilters.DenoiseMax'], '');
    const denoiseMin = denoiseMinRaw ? clampNumber(parseInt(denoiseMinRaw, 10), 0, 100) : null;
    const denoiseMax = denoiseMaxRaw ? clampNumber(parseInt(denoiseMaxRaw, 10), 0, 100) : null;

    if (denoiseBoost !== 0) {
        Variables.denoise_boost = denoiseBoost;
        denoiseLevel = clampNumber(denoiseLevel + denoiseBoost, 0, 100);
        Logger.ILog(`Applied denoise boost: ${denoiseBoost} (now ${denoiseLevel})`);
    }
    if (denoiseMin !== null && denoiseLevel < denoiseMin) {
        Variables.denoise_min = denoiseMin;
        denoiseLevel = denoiseMin;
        Logger.ILog(`Applied denoise min clamp: ${denoiseMin} (now ${denoiseLevel})`);
    }
    if (denoiseMax !== null && denoiseLevel > denoiseMax) {
        Variables.denoise_max = denoiseMax;
        denoiseLevel = denoiseMax;
        Logger.ILog(`Applied denoise max clamp: ${denoiseMax} (now ${denoiseLevel})`);
    }

    // Store computed values for downstream nodes
    Variables.denoiseLevel = denoiseLevel;
    Variables.isRestoredContent = isRestoredContent;
    Variables.isOldCelAnimation = isOldCelAnimation;
    Variables.sourceBitrateKbps = Math.round(bitrateKbps);

    // ===== APPLY FILTERS =====
    // When the filtergraph is using hardware frames (eg via QSV), CPU-only filters must be wrapped with
    // hwdownload (and hwupload when needed). We accumulate CPU filters that require bridging in hybridCpuFilters.
    const hybridCpuFilters = [];
    const appliedFiltersSummary = [];
    const appliedFiltersForExecutor = [];
    // For QSV hwframes, hwdownload only supports a limited set of SW formats (typically nv12/p010le).
    // For 10-bit pipelines, keep the CPU detour in p010le end-to-end to avoid unintended nv12 fallbacks.
    const hybridCpuFormat = targetBitDepth >= 10 ? 'p010le' : 'yuv420p';
    const uploadHwFormat = targetBitDepth >= 10 ? 'p010le' : 'nv12';
    const skipMpDecimate = truthy(Variables.SkipMpDecimate) || truthy(Variables.SkipDecimate);
    const forceMpDecimate = truthy(Variables.ForceMpDecimate);
    let enableMpDecimate = false;
    let mpDecimateReason = 'disabled';
    if (skipMpDecimate) {
        enableMpDecimate = false;
        mpDecimateReason = 'skipped (SkipMpDecimate=true)';
    } else if (!mpDecimateAnimationEnabled && !forceMpDecimate) {
        enableMpDecimate = false;
        mpDecimateReason = 'disabled (MpDecimateAnimation=false)';
    } else if (!isAnimation) {
        enableMpDecimate = false;
        mpDecimateReason = 'not-animation';
    } else if (hwEncoder && (hwEncoder !== 'qsv' || !AllowCpuFiltersWithHardwareEncode)) {
        enableMpDecimate = false;
        mpDecimateReason =
            hwEncoder !== 'qsv' ? `unsupported-hw-encoder:${hwEncoder}` : 'skipped (hardware-encode-no-cpu-allowed)';
    } else {
        if (forceMpDecimate) {
            enableMpDecimate = true;
            mpDecimateReason = 'forced';
        } else {
            try {
                const ffmpegPath = Flow.GetToolPath('FFmpeg') || Flow.GetToolPath('ffmpeg') || Variables.ffmpeg;
                const inputFile =
                    (fileVar && fileVar.Orig && fileVar.Orig.FullName) ||
                    (fileVar && fileVar.FullName) ||
                    Flow.WorkingFile;
                const decision = shouldEnableMpDecimateAuto(
                    ffmpegPath,
                    inputFile,
                    duration,
                    sourceFps,
                    year,
                    isAnimation
                );
                enableMpDecimate = decision.enable;
                mpDecimateReason = decision.reason;
            } catch (err) {
                enableMpDecimate = false;
                mpDecimateReason = `auto-error:${err}`;
            }
        }
    }

    Variables['mpdecimate_enabled'] = enableMpDecimate;
    Variables['mpdecimate_reason'] = mpDecimateReason;
    Variables['mpdecimate_filter'] = mpDecimateFilter;

    // We'll attach mpdecimate after denoise decisions, but enforce CFR framing up-front when it's enabled.
    if (enableMpDecimate) {
        const outputRate = Variables.MpDecimateCfrRate || Variables.CfrRate || getCfrRateForMpDecimate(sourceFps);
        const cfr = ensureCfrFramingInEncodingParameters(video, outputRate);
        if (cfr.changed) Logger.WLog(`Enabled CFR output framing for mpdecimate (-fps_mode cfr -r ${outputRate}).`);
        Variables.applied_fps_mode = 'cfr';
        Variables.applied_r = String(outputRate);
        Logger.ILog(`mpdecimate decision: enabled (${mpDecimateReason})`);
    } else {
        Variables.applied_mpdecimate = `skipped (${mpDecimateReason})`;
        Logger.DLog(`mpdecimate decision: disabled (${mpDecimateReason})`);
    }

    // ===== AUTO DEINTERLACE (optional) =====
    if (AutoDeinterlace) {
        try {
            const ffmpegPath = Flow.GetToolPath('FFmpeg') || Flow.GetToolPath('ffmpeg') || Variables.ffmpeg;
            const inputFile =
                (fileVar && fileVar.Orig && fileVar.Orig.FullName) || (fileVar && fileVar.FullName) || Flow.WorkingFile;
            if (ffmpegPath && inputFile) {
                const idet = detectInterlacedWithIdet(ffmpegPath, inputFile, duration);
                Variables.interlace_detect_reason = idet.reason;
                Variables.interlace_tff = idet.tff;
                Variables.interlace_bff = idet.bff;
                Variables.interlace_progressive = idet.progressive;
                Variables.interlace_undetermined = idet.undetermined;
                Variables.detected_interlaced = idet.interlaced;
                Variables.detected_progressive = idet.confirmedProgressive === true;

                Logger.ILog(
                    `Interlace detect: interlaced=${idet.interlaced} (TFF=${idet.tff}, BFF=${idet.bff}, P=${idet.progressive}, U=${idet.undetermined})`
                );

                if (idet.interlaced) {
                    const addedVia = addVideoFilter(video, 'deinterlace_qsv');
                    if (!addedVia) {
                        Logger.ELog('Unable to attach deinterlace_qsv filter');
                        return -1;
                    }
                    appliedFiltersSummary.push('deinterlace_qsv');
                    appliedFiltersForExecutor.push('deinterlace_qsv');
                    addedHardwareOnlyFilters = true;
                } else if (idet.confirmedProgressive) {
                    // Progressive segmented frames can carry interlaced flags.
                    // Correct flags before QSV VPP and encoding, in both passes.
                    const addedVia = addVideoFilter(video, 'setfield=prog');
                    if (!addedVia) return -1;
                    appliedFiltersSummary.push('setfield=prog');
                    appliedFiltersForExecutor.push('setfield=prog');
                }
            } else {
                Logger.WLog(
                    'AutoDeinterlace enabled but ffmpeg path or input file missing; skipping interlace detection'
                );
            }
        } catch (err) {
            Logger.WLog(`AutoDeinterlace failed: ${err}`);
        }
    }

    const cpuFiltersNeedHwBridge = () => hwFramesLikely || addedHardwareOnlyFilters;

    if (denoiseMode === 'off') {
        SkipDenoise = true;
        denoiseLevel = 0;
        Variables.applied_denoise = 'off';
        Logger.ILog('DenoiseMode=off; skipping denoise');
    }

    let wantQsvDenoise = false;
    let wantCpuDenoise = false;
    if (!SkipDenoise && denoiseLevel > 0) {
        if (denoiseMode === 'qsv') {
            wantQsvDenoise = hwEncoder === 'qsv';
            wantCpuDenoise = false;
        } else if (denoiseMode === 'cpu') {
            wantQsvDenoise = false;
            wantCpuDenoise = true;
        } else if (denoiseMode === 'both') {
            wantQsvDenoise = hwEncoder === 'qsv';
            wantCpuDenoise = true;
        } else {
            // auto
            wantQsvDenoise = hwEncoder === 'qsv';
            wantCpuDenoise = UseCPUFilters && !isHardwareEncode;
            if (!wantCpuDenoise && forceHqdn3d) wantCpuDenoise = true;
        }
    }
    Variables.wants_qsv_denoise = wantQsvDenoise;
    Variables.wants_cpu_denoise = wantCpuDenoise;

    if (!SkipDenoise && denoiseLevel > 0) {
        if (wantCpuDenoise && UseCPUFilters && !isHardwareEncode && !cpuFiltersNeedHwBridge()) {
            // ===== CPU MODE: hqdn3d =====
            let hqdn3dValue;
            if (forceHqdn3d) {
                hqdn3dValue = forceHqdn3d;
                Logger.ILog(`Forced CPU denoise: hqdn3d=${hqdn3dValue}`);
            } else {
                // Convert level to hqdn3d params: spatial 0-8, temporal 0-16
                const spatial = ((denoiseLevel * 8) / 100).toFixed(1);
                const temporal = ((denoiseLevel * 16) / 100).toFixed(1);
                hqdn3dValue = `${spatial}:${spatial}:${temporal}:${temporal}`;
                Logger.ILog(`Auto CPU denoise for ${year}: hqdn3d=${hqdn3dValue} (level ${denoiseLevel}%)`);
            }
            const addedVia = addVideoFilter(video, `hqdn3d=${hqdn3dValue}`);
            if (!addedVia) {
                Logger.ELog(
                    `Unable to attach CPU denoise filter; no compatible filter collection found on video stream.`
                );
                return -1;
            }
            Variables['applied_denoise_cpu'] = `hqdn3d=${hqdn3dValue}`;
            Variables.applied_denoise = Variables['applied_denoise_cpu'];
            appliedFiltersSummary.push(Variables['applied_denoise_cpu']);
            appliedFiltersForExecutor.push(Variables['applied_denoise_cpu']);

            // DEBAND - Removes color banding (essential for animation)
            if (isAnimation && year <= 2010) {
                let debandParams;
                if (isOldCelAnimation && (AggressiveCompression || isRestoredContent)) {
                    // Aggressive debanding for old restored animation
                    debandParams = '1thr=0.06:2thr=0.06:3thr=0.06:range=24:blur=1';
                } else if (year <= 1995) {
                    debandParams = '1thr=0.05:2thr=0.05:3thr=0.05:range=20:blur=1';
                } else {
                    debandParams = '1thr=0.04:2thr=0.04:3thr=0.04:range=16:blur=1';
                }
                addVideoFilter(video, `deband=${debandParams}`);
                Logger.ILog(`Applied deband filter: ${debandParams}`);
                Variables.applied_deband = debandParams;
                appliedFiltersSummary.push(`deband=${debandParams}`);
                appliedFiltersForExecutor.push(`deband=${debandParams}`);
            }
        } else if (wantCpuDenoise && UseCPUFilters && !isHardwareEncode && cpuFiltersNeedHwBridge()) {
            // ===== CPU FILTERS WITH HW FRAMES: download to system memory, apply CPU filters, (no upload needed for CPU encoders) =====
            let hqdn3dValue;
            if (forceHqdn3d) {
                hqdn3dValue = forceHqdn3d;
                Logger.ILog(`Forced CPU denoise (hwdownload path): hqdn3d=${hqdn3dValue}`);
            } else {
                const spatial = ((denoiseLevel * 8) / 100).toFixed(1);
                const temporal = ((denoiseLevel * 16) / 100).toFixed(1);
                hqdn3dValue = `${spatial}:${spatial}:${temporal}:${temporal}`;
                Logger.ILog(
                    `Auto CPU denoise (hwdownload path) for ${year}: hqdn3d=${hqdn3dValue} (level ${denoiseLevel}%)`
                );
            }
            hybridCpuFilters.push(`hqdn3d=${hqdn3dValue}`);
            Variables['applied_denoise_cpu'] = `hqdn3d=${hqdn3dValue}`;
            Variables.applied_denoise = Variables['applied_denoise_cpu'];
            appliedFiltersSummary.push(Variables['applied_denoise_cpu']);

            if (isAnimation && year <= 2010) {
                let debandParams;
                if (isOldCelAnimation && (AggressiveCompression || isRestoredContent)) {
                    debandParams = '1thr=0.06:2thr=0.06:3thr=0.06:range=24:blur=1';
                } else if (year <= 1995) {
                    debandParams = '1thr=0.05:2thr=0.05:3thr=0.05:range=20:blur=1';
                } else {
                    debandParams = '1thr=0.04:2thr=0.04:3thr=0.04:range=16:blur=1';
                }
                hybridCpuFilters.push(`deband=${debandParams}`);
                Logger.ILog(`Applied deband filter (hwdownload path): ${debandParams}`);
                Variables.applied_deband = debandParams;
                appliedFiltersSummary.push(`deband=${debandParams}`);
            }
        } else {
            // ===== HARDWARE MODE =====
            // When hardware encoding is used, avoid CPU filters unless explicitly allowed (they commonly break hwaccel pipelines).
            if (hwEncoder === 'qsv') {
                // Use vpp_qsv denoise explicitly. Do NOT use video.Denoise (it maps to CPU hqdn3d in current runners).
                let qsvDenoiseValue;
                let vppFilter;
                if (wantQsvDenoise) {
                    if (forceVppQsv) {
                        qsvDenoiseValue = Math.max(0, Math.min(100, parseInt(forceVppQsv) || 32));
                        Logger.ILog(`Forced QSV denoise: vpp_qsv=denoise=${qsvDenoiseValue}`);
                    } else {
                        qsvDenoiseValue = clampNumber(denoiseLevel, 0, 100);
                        Logger.ILog(
                            `Auto QSV denoise for ${year}: vpp_qsv=denoise=${qsvDenoiseValue} (level ${denoiseLevel}%)`
                        );
                    }

                    // Keep denoise in the source format. Fusing NV12 -> P010 conversion
                    // or crop with denoise skips noise removal on some Intel drivers.
                    const denoiseBits = sourceBits || (isHDR || isDolbyVision ? 10 : targetBitDepth);
                    let cropOptions = '';
                    if (hasCrop(video)) {
                        const crop = video.Crop;
                        cropOptions = `cw=${crop.Width}:ch=${crop.Height}:cx=${crop.X || 0}:cy=${crop.Y || 0}`;
                        try {
                            video.Crop = null;
                        } catch (err) {}
                    }
                    vppFilter = ffmpegHelpers.buildQsvDenoiseFilter(
                        qsvDenoiseValue,
                        denoiseBits,
                        targetBitDepth,
                        cropOptions
                    );
                    Variables.qsv_denoise_source_format = denoiseBits >= 10 ? 'p010le' : 'nv12';
                    Variables.applied_vpp_qsv_filter = vppFilter;
                    addedHardwareOnlyFilters = true;

                    // Remove any scale_qsv format filters added by Video Encode Advanced node
                    // to prevent duplicate -filter:v:0 arguments in the final command.
                    const removedScaleQsv = removeScaleQsvFormatFilters(video);
                    if (removedScaleQsv > 0) {
                        Logger.ILog(
                            `Removed ${removedScaleQsv} scale_qsv format filter(s) from video stream; the planned GPU chain handles format conversion`
                        );
                    }
                } else {
                    Variables['applied_denoise_qsv'] = 'skipped';
                    Variables.applied_vpp_qsv_filter = '';
                    Logger.ILog(`Skipping QSV denoise (DenoiseMode=${denoiseMode})`);
                }

                // Debug: Deep dump of FfmpegBuilderModel and Video stream to JSON
                function dumpValue(val, depth, maxDepth, path) {
                    if (depth > maxDepth) return '[depth limit]';
                    if (val === null) return null;
                    if (val === undefined) return null;
                    if (typeof val === 'function') return '[fn]';
                    if (typeof val === 'string') return val;
                    if (typeof val === 'number' || typeof val === 'boolean') return val;

                    // Check for .NET List with Count property
                    try {
                        if (typeof val.Count === 'number' && typeof val.get_Item === 'function') {
                            const items = [];
                            for (let i = 0; i < Math.min(val.Count, 20); i++) {
                                items.push(dumpValue(val.get_Item(i), depth + 1, maxDepth, path + '[' + i + ']'));
                            }
                            return items;
                        }
                    } catch (e) {}

                    // Check for IEnumerable
                    try {
                        if (typeof val.GetEnumerator === 'function') {
                            const items = [];
                            const enumerator = val.GetEnumerator();
                            let count = 0;
                            while (enumerator.MoveNext() && count < 20) {
                                items.push(
                                    dumpValue(enumerator.Current, depth + 1, maxDepth, path + '[' + count + ']')
                                );
                                count++;
                            }
                            if (items.length > 0) return items;
                        }
                    } catch (e) {}

                    // Regular object - enumerate properties
                    if (typeof val === 'object') {
                        const result = {};
                        let propCount = 0;
                        for (const key in val) {
                            if (propCount > 30) {
                                result['...'] = 'truncated';
                                break;
                            }
                            try {
                                const propVal = val[key];
                                if (typeof propVal !== 'function') {
                                    result[key] = dumpValue(propVal, depth + 1, maxDepth, path + '.' + key);
                                    propCount++;
                                }
                            } catch (e) {
                                result[key] = '[err]';
                            }
                        }
                        return result;
                    }
                    return String(val).substring(0, 100);
                }

                try {
                    const videoDump = {
                        Stream: video.Stream ? String(video.Stream) : null,
                        Codec: video.Codec,
                        Index: video.Index,
                        HasChange: video.HasChange,
                        ForcedChange: video.ForcedChange,
                        Deleted: video.Deleted,
                        Filter: dumpValue(video.Filter, 0, 2, 'Filter'),
                        Filters: dumpValue(video.Filters, 0, 2, 'Filters'),
                        OptionalFilter: dumpValue(video.OptionalFilter, 0, 2, 'OptionalFilter'),
                        FilterComplex: dumpValue(video.FilterComplex, 0, 2, 'FilterComplex'),
                        EncodingParameters: dumpValue(video.EncodingParameters, 0, 2, 'EncodingParameters'),
                        AdditionalParameters: dumpValue(video.AdditionalParameters, 0, 2, 'AdditionalParameters'),
                        Crop: video.Crop,
                        Scaling: video.Scaling,
                        Deinterlace: video.Deinterlace,
                        Denoise: video.Denoise,
                        ConvertToSdr: video.ConvertToSdr,
                        Fps: video.Fps,
                        Tag: video.Tag,
                        Metadata: dumpValue(video.Metadata, 0, 2, 'Metadata')
                    };
                    Logger.ILog(`VIDEO STREAM JSON:\n${JSON.stringify(videoDump, null, 2)}`);
                } catch (err) {
                    Logger.WLog(`Could not dump video stream: ${err}`);
                }

                // Use the simple approach from community scripts: video.Filter.Add()
                // This is a .NET List<string> that the FFmpeg Builder processes.
                if (wantQsvDenoise && vppFilter) {
                    try {
                        video.Filter.Add(vppFilter);
                        Logger.ILog(`Added QSV filter via video.Filter.Add(): ${vppFilter}`);
                    } catch (err) {
                        Logger.ELog(`Failed to add filter via video.Filter.Add(): ${err}`);
                        return -1;
                    }

                    appliedFiltersForExecutor.push(vppFilter);

                    Variables['applied_denoise_qsv'] = `vpp_qsv=denoise=${qsvDenoiseValue}`;
                    Variables.qsv_denoise_value = qsvDenoiseValue;
                    Variables.applied_denoise = Variables['applied_denoise_qsv'];
                    appliedFiltersSummary.push(Variables['applied_denoise_qsv']);
                }

                // Optional CPU filters in hybrid mode (download frames -> CPU filter -> upload frames)
                if (AllowCpuFiltersWithHardwareEncode) {
                    if (wantCpuDenoise) {
                        let hqdn3dValue;
                        if (forceHqdn3d) {
                            hqdn3dValue = forceHqdn3d;
                            Logger.ILog(`Forced CPU denoise (hardware encode): hqdn3d=${hqdn3dValue}`);
                        } else {
                            const spatial = ((denoiseLevel * 8) / 100).toFixed(1);
                            const temporal = ((denoiseLevel * 16) / 100).toFixed(1);
                            hqdn3dValue = `${spatial}:${spatial}:${temporal}:${temporal}`;
                            Logger.ILog(
                                `Auto CPU denoise (hardware encode) for ${year}: hqdn3d=${hqdn3dValue} (level ${denoiseLevel}%)`
                            );
                        }

                        if (cpuFiltersNeedHwBridge()) {
                            hybridCpuFilters.push(`hqdn3d=${hqdn3dValue}`);
                        } else {
                            const addedVia = addVideoFilter(video, `hqdn3d=${hqdn3dValue}`);
                            if (!addedVia) {
                                Logger.ELog('Unable to attach CPU denoise filter (hardware encode)');
                                return -1;
                            }
                            appliedFiltersForExecutor.push(`hqdn3d=${hqdn3dValue}`);
                        }

                        Variables['applied_denoise_cpu'] = `hqdn3d=${hqdn3dValue}`;
                        appliedFiltersSummary.push(Variables['applied_denoise_cpu']);

                        if (
                            Variables['applied_denoise_qsv'] &&
                            Variables['applied_denoise_qsv'].indexOf('vpp_qsv=') === 0 &&
                            Variables['applied_denoise_cpu'] &&
                            Variables['applied_denoise_cpu'].indexOf('hqdn3d=') === 0
                        ) {
                            Variables.applied_denoise = `${Variables['applied_denoise_qsv']},${Variables['applied_denoise_cpu']}`;
                        } else if (
                            Variables['applied_denoise_cpu'] &&
                            Variables['applied_denoise_cpu'].indexOf('hqdn3d=') === 0
                        ) {
                            Variables.applied_denoise = Variables['applied_denoise_cpu'];
                        }
                    }

                    if (isAnimation && year <= 2010) {
                        let debandParams;
                        if (isOldCelAnimation && (AggressiveCompression || isRestoredContent)) {
                            debandParams = '1thr=0.06:2thr=0.06:3thr=0.06:range=24:blur=1';
                        } else if (year <= 1995) {
                            debandParams = '1thr=0.05:2thr=0.05:3thr=0.05:range=20:blur=1';
                        } else {
                            debandParams = '1thr=0.04:2thr=0.04:3thr=0.04:range=16:blur=1';
                        }
                        if (cpuFiltersNeedHwBridge()) {
                            hybridCpuFilters.push(`deband=${debandParams}`);
                        } else {
                            const deband = `deband=${debandParams}`;
                            const addedVia = addVideoFilter(video, deband);
                            if (!addedVia) {
                                Logger.ELog('Unable to attach deband filter (QSV extras)');
                                return -1;
                            }
                            appliedFiltersForExecutor.push(deband);
                        }
                        Variables.applied_deband = debandParams;
                        appliedFiltersSummary.push(`deband=${debandParams}`);
                        Logger.ILog(`CPU deband enabled: ${debandParams}`);
                    }
                }
            } else {
                Logger.WLog(
                    `Hardware encoder detected (${hwEncoder}), but no safe hardware denoise is configured in this script; skipping denoise.`
                );
                Variables.applied_denoise = 'none (hardware)';
            }
        }
    } else {
        Logger.ILog(`No denoising needed for ${year} content`);
        Variables.applied_denoise = 'none';
    }

    // ===== OPTIONAL DUPLICATE FRAME REMOVAL (mpdecimate) =====
    // mpdecimate drops near-duplicate frames. We keep output CFR for robust playback, and regenerate timestamps
    // with setpts after mpdecimate to avoid non-monotonic DTS spam.
    if (enableMpDecimate) {
        if (cpuFiltersNeedHwBridge()) {
            // Hardware frames path: use hwdownload (and hwupload when QSV encode is used).
            hybridCpuFilters.push(mpDecimateFilter);
            if (shouldAddSetPtsAfterMpDecimate(mpDecimateFilter)) hybridCpuFilters.push('setpts=N/FRAME_RATE/TB');
            Variables.applied_mpdecimate = `${mpDecimateFilter} (hybrid)`;
            appliedFiltersSummary.push(mpDecimateFilter);
            Logger.ILog(`mpdecimate enabled (hybrid): ${mpDecimateFilter}`);
        } else {
            // CPU frames path: attach directly, even if encoding is QSV (FFmpeg will upload frames for the encoder).
            const mp = shouldAddSetPtsAfterMpDecimate(mpDecimateFilter)
                ? mpDecimateFilter + ',setpts=N/FRAME_RATE/TB'
                : mpDecimateFilter;
            const addedVia = addVideoFilter(video, mp);
            if (!addedVia) {
                Logger.ELog('Unable to attach mpdecimate filter');
                return -1;
            }
            Variables.applied_mpdecimate = mp;
            appliedFiltersSummary.push(mpDecimateFilter);
            appliedFiltersForExecutor.push(mp);
            Logger.ILog(`Applied mpdecimate via ${addedVia}: ${mp}`);
        }
    }

    // ===== BANDING FIXES (heuristics) =====
    // Banding can be introduced by the source (8-bit / heavy compression) or made more visible by HDR and some displays.
    // We keep this conservative: apply mild gradfun for HDR/DoVi, and stronger deband mainly for animation/8-bit sources.
    if (!skipBandingFix) {
        const wantGradfun = isHDR || isDolbyVision || (!isAnimation && year <= 2005);
        if (wantGradfun) {
            const gradfun =
                isHDR || isDolbyVision ? 'gradfun=strength=0.9:radius=16' : 'gradfun=strength=1.2:radius=16';
            if (isHardwareEncode && !AllowCpuFiltersWithHardwareEncode) {
                Logger.ILog('Skipping gradfun due to hardware encoder (CPU filter)');
            } else if (cpuFiltersNeedHwBridge()) {
                hybridCpuFilters.push(gradfun);
                Variables.applied_gradfun = true;
                appliedFiltersSummary.push(gradfun);
                Logger.ILog(`CPU gradfun enabled (hwdownload path): ${gradfun}`);
            } else {
                addVideoFilter(video, gradfun);
                Variables.applied_gradfun = true;
                appliedFiltersSummary.push(gradfun);
                Logger.ILog(`Applied gradfun: ${gradfun}`);
                appliedFiltersForExecutor.push(gradfun);
            }
        }

        // Deband is more aggressive; keep it mostly to animation and 8-bit sources where banding is common.
        const likely8bitSource = sourceBits === 8 || (sourceBits === 0 && targetBitDepth >= 10);
        const wantDeband =
            forceDeband || (isAnimation && year <= 2015) || (likely8bitSource && (isHDR || isDolbyVision));
        if (wantDeband && !Variables.applied_deband) {
            let debandParams;
            if (isHDR || isDolbyVision) {
                // Mild deband for HDR/DoVi (avoid flattening details)
                debandParams = '1thr=0.02:2thr=0.02:3thr=0.02:range=16:blur=1';
            } else if (isAnimation && year <= 1995 && (AggressiveCompression || isRestoredContent)) {
                debandParams = '1thr=0.06:2thr=0.06:3thr=0.06:range=24:blur=1';
            } else if (isAnimation && year <= 2005) {
                debandParams = '1thr=0.04:2thr=0.04:3thr=0.04:range=16:blur=1';
            } else {
                debandParams = '1thr=0.03:2thr=0.03:3thr=0.03:range=16:blur=1';
            }

            const deband = `deband=${debandParams}`;
            if (isHardwareEncode && !AllowCpuFiltersWithHardwareEncode) {
                Logger.ILog('Skipping deband due to hardware encoder (CPU filter)');
            } else if (cpuFiltersNeedHwBridge()) {
                hybridCpuFilters.push(deband);
                Variables.applied_deband = debandParams;
                appliedFiltersSummary.push(deband);
                Logger.ILog(`CPU deband enabled (hwdownload path): ${debandParams}`);
            } else {
                addVideoFilter(video, deband);
                Variables.applied_deband = debandParams;
                appliedFiltersSummary.push(deband);
                Logger.ILog(`Applied deband: ${debandParams}`);
                appliedFiltersForExecutor.push(deband);
            }
        }
    } else {
        Logger.ILog('Banding fixes skipped (SkipBandingFix=true)');
    }

    if (hybridCpuFilters.length > 0) {
        // Build a single, ordered CPU segment that safely bridges HW->SW (and back to HW for QSV encodes when needed).
        const hybridCpuUpload = truthy(Variables['CleaningFilters.HybridCpuUpload']);
        const needUploadBackToHw = isHardwareEncode && hwEncoder === 'qsv' && hybridCpuUpload;
        const parts = ['hwdownload', `format=${uploadHwFormat}`];
        if (hybridCpuFormat !== uploadHwFormat) parts.push(`format=${hybridCpuFormat}`);
        for (let i = 0; i < hybridCpuFilters.length; i++) parts.push(hybridCpuFilters[i]);
        if (needUploadBackToHw) {
            parts.push('hwupload=extra_hw_frames=64');
        }
        let hybrid = parts.join(',');
        if (needUploadBackToHw) {
            // Main10-safe: ensure we upload p010le (not yuv420p10le) back to QSV surfaces.
            hybrid = ensureUploadFormatBeforeHwUpload(hybrid, uploadHwFormat);
        }
        const addedVia = addVideoFilter(video, hybrid);
        if (!addedVia) {
            Logger.ELog(
                `Unable to attach hybrid CPU filter chain; no compatible filter collection found on video stream.`
            );
            return -1;
        }
        Variables.applied_hybrid_cpu_filters = hybridCpuFilters.join(',');
        Variables['applied_hybrid_cpu_filters_mode'] = needUploadBackToHw ? 'hwdownload+hwupload' : 'hwdownload-only';
        Logger.ILog(
            `Attached hybrid CPU filter chain (${Variables['applied_hybrid_cpu_filters_mode']}) via ${addedVia}: ${hybrid}`
        );
        appliedFiltersForExecutor.push(hybrid);
    }

    Variables['video_filters'] = appliedFiltersSummary.join(',');
    const filters = appliedFiltersForExecutor.slice();
    Variables.filters = filters.join(',');

    // Prevent FFmpeg Builder from emitting a second `-filter:v:0 scale_qsv=format=p010le` when using QSV 10-bit,
    // which would override our computed filter chain.
    try {
        const p = preventQsvPixFmtDoubleFilter(video, hwEncoder, targetBitDepth, appliedFiltersForExecutor);
        if (p.changed) {
            Logger.ILog(`QSV pix_fmt/scale workaround applied (${p.reason})`);
        } else {
            Logger.DLog(`QSV pix_fmt/scale workaround skipped (${p.reason})`);
        }
    } catch (err) {
        Logger.WLog(`Failed applying QSV pix_fmt/scale workaround: ${err}`);
    }

    // Some FileFlows runner/builder versions (especially FFmpeg Builder "New mode") primarily apply video filters from
    // EncodingParameters (-filter:v:0), and can ignore script-added Filter/Filters collections. Ensure our computed filters
    // are present in the encoding filter argument.
    try {
        const hasFiltersToApply = appliedFiltersForExecutor.length > 0;
        const forceEncodingParamFilter =
            hasFiltersToApply || truthy(Variables['CleaningFilters.ForceEncodingParamFilter']);
        const ensured = ensureSingleVideoFilterArgAcrossParams(
            video,
            appliedFiltersForExecutor,
            forceEncodingParamFilter
        );
        if (ensured.changed) {
            const b = ensured.before ? ensured.before.substring(0, 220) : '';
            const a = ensured.after ? ensured.after.substring(0, 220) : '';
            Logger.WLog(`Ensured single video filter arg (${ensured.reason}). Before: '${b}' After: '${a}'`);
        } else {
            Logger.DLog(`Video filter args unchanged (${ensured.reason}).`);
        }
    } catch (err) {
        Logger.WLog(`Failed ensuring single video filter arg: ${err}`);
    }

    /**
     * FILTER SUMMARY
     * ==============
     * Applied filters based on content type:
     *
     * DENOISE:
     *   - CPU mode: hqdn3d (spatial + temporal denoising)
     *   - QSV mode: vpp_qsv denoise (hardware accelerated)
     *
     * DEBAND (animation <= 2010):
     *   - Removes color banding common in older animation
     *   - Strength varies by age and restoration status
     *
     * GRADFUN (live action <= 2005):
     *   - Light gradient debanding for older live action
     *
     * MPDECIMATE (heuristic for Animation/Anime):
     *   - Drops near-duplicate frames, keeps output CFR via -fps_mode cfr + -r, and regenerates timestamps via setpts
     *   - Auto-enabled when it meaningfully reduces frame count (or forced via param/Variables)
     *
     * OPTIONAL (manual use / not implemented here):
     *   - nlmeans: High quality denoiser (very slow, use for archival)
     *   - unsharp: Sharpening after denoise (can hurt compression)
     */

    // Apply QSV tuning (only add if missing).
    if (hwEncoder === 'qsv') {
        try {
            const skipQsvTuning = truthy(Variables['CleaningFilters.SkipQsvTuning']);
            if (skipQsvTuning) {
                Logger.WLog('Skipping QSV tuning params (Variables[CleaningFilters.SkipQsvTuning]=true)');
            } else {
                const ep = video.EncodingParameters;
                if (listCount(ep) === null) {
                    Logger.WLog('Unable to apply QSV tuning params: EncodingParameters is not a mutable list');
                } else {
                    const fps =
                        parseFloat(
                            (videoVar && videoVar.FramesPerSecond) ||
                                (viVar && viVar.FramesPerSecond) ||
                                (viVar && viVar.FPS) ||
                                (videoVar && videoVar.FPS) ||
                                24
                        ) || 24;

                    const videoOutIndex = 0;
                    const scopeVideo0 = hasMultipleOutputVideoStreams;

                    const isFlag = (flag) => (t) => t === flag || t.startsWith(flag + ':') || t.startsWith(flag + ':v');
                    const scopedFlag = (flag) => (scopeVideo0 ? `${flag}:v:${videoOutIndex}` : flag);

                    function removeUnscopedVariants(flag) {
                        if (!scopeVideo0) return;
                        // Remove unscoped or partially-scoped variants so we can safely re-add a fully scoped flag.
                        removeArgWithValue(ep, (t) => t === flag);
                        removeArgWithValue(ep, (t) => t === `${flag}:v`);
                        removeArgWithValue(ep, (t) => t === `${flag}:v:`);
                    }

                    const added = [];
                    const override = truthy(Variables['CleaningFilters.QsvTune.Override']);

                    const extBrc = clampNumber(
                        firstDefinedVariableNumber(
                            ['CleaningFilters.QsvTune.ExtBrc', 'CleaningFilters.QsvTune.ExtBRC'],
                            1
                        ),
                        0,
                        1
                    );
                    const bFrames = clampNumber(
                        firstDefinedVariableNumber(
                            ['CleaningFilters.QsvTune.BFrames', 'CleaningFilters.QsvTune.Bf'],
                            7
                        ),
                        0,
                        7
                    );
                    const refs = clampNumber(
                        firstDefinedVariableNumber(
                            ['CleaningFilters.QsvTune.Refs'],
                            isAnimation && (AggressiveCompression || isOldCelAnimation || isRestoredContent) ? 6 : 4
                        ),
                        1,
                        16
                    );

                    const gopSeconds = clampNumber(
                        firstDefinedVariableNumber(['CleaningFilters.QsvTune.GopSeconds'], 5),
                        1,
                        20
                    );
                    const gop2 = Math.max(24, Math.min(600, Math.round(fps * gopSeconds)));

                    const adaptiveI = clampNumber(
                        firstDefinedVariableNumber(['CleaningFilters.QsvTune.AdaptiveI'], 1),
                        0,
                        1
                    );
                    const adaptiveB = clampNumber(
                        firstDefinedVariableNumber(['CleaningFilters.QsvTune.AdaptiveB'], 1),
                        0,
                        1
                    );

                    if (override) {
                        removeArgWithValue(ep, isFlag('-extbrc'));
                    } else {
                        removeUnscopedVariants('-extbrc');
                    }
                    if (
                        ensureArgWithValue(
                            ep,
                            scopedFlag('-extbrc'),
                            String(extBrc),
                            (t) => t === scopedFlag('-extbrc')
                        )
                    )
                        added.push(`${scopedFlag('-extbrc')} ${extBrc}`);

                    // Lookahead (optional; can improve compression, but costs throughput and may be unsupported on some stacks).
                    if (truthy(QsvLookAhead)) {
                        if (override) {
                            removeArgWithValue(ep, isFlag('-look_ahead'));
                        } else {
                            removeUnscopedVariants('-look_ahead');
                        }
                        if (
                            ensureArgWithValue(
                                ep,
                                scopedFlag('-look_ahead'),
                                '1',
                                (t) => t === scopedFlag('-look_ahead')
                            )
                        )
                            added.push(`${scopedFlag('-look_ahead')} 1`);

                        const ladRaw = firstDefinedVariableString(['CleaningFilters.QsvTune.LookAheadDepth'], '');
                        const lad = ladRaw ? clampNumber(parseFloat(ladRaw), 1, 200) : null;
                        if (lad && !isNaN(lad)) {
                            if (override) {
                                removeArgWithValue(ep, isFlag('-look_ahead_depth'));
                            } else {
                                removeUnscopedVariants('-look_ahead_depth');
                            }
                            if (
                                ensureArgWithValue(
                                    ep,
                                    scopedFlag('-look_ahead_depth'),
                                    String(lad),
                                    (t) => t === scopedFlag('-look_ahead_depth')
                                )
                            )
                                added.push(`${scopedFlag('-look_ahead_depth')} ${lad}`);
                        }
                    }

                    // B-frames / refs (mostly impacts compression at same quality).
                    if (override) {
                        removeArgWithValue(ep, isFlag('-bf'));
                    } else {
                        removeUnscopedVariants('-bf');
                    }
                    if (ensureArgWithValue(ep, scopedFlag('-bf'), String(bFrames), (t) => t === scopedFlag('-bf')))
                        added.push(`${scopedFlag('-bf')} ${bFrames}`);

                    if (override) {
                        removeArgWithValue(ep, isFlag('-refs'));
                    } else {
                        removeUnscopedVariants('-refs');
                    }
                    if (ensureArgWithValue(ep, scopedFlag('-refs'), String(refs), (t) => t === scopedFlag('-refs')))
                        added.push(`${scopedFlag('-refs')} ${refs}`);

                    // Adaptive frame decisions.
                    if (override) {
                        removeArgWithValue(ep, isFlag('-adaptive_i'));
                    } else {
                        removeUnscopedVariants('-adaptive_i');
                    }
                    if (
                        ensureArgWithValue(
                            ep,
                            scopedFlag('-adaptive_i'),
                            String(adaptiveI),
                            (t) => t === scopedFlag('-adaptive_i')
                        )
                    )
                        added.push(`${scopedFlag('-adaptive_i')} ${adaptiveI}`);

                    if (override) {
                        removeArgWithValue(ep, isFlag('-adaptive_b'));
                    } else {
                        removeUnscopedVariants('-adaptive_b');
                    }
                    if (
                        ensureArgWithValue(
                            ep,
                            scopedFlag('-adaptive_b'),
                            String(adaptiveB),
                            (t) => t === scopedFlag('-adaptive_b')
                        )
                    )
                        added.push(`${scopedFlag('-adaptive_b')} ${adaptiveB}`);

                    // GOP (seekability + compression tradeoff). Do not override if the node already set one.
                    const gopPred = (t) => t === '-g' || t === '-g:v' || t.startsWith('-g:') || t.startsWith('-g:v');
                    if (override) removeArgWithValue(ep, gopPred);
                    if (!override && scopeVideo0) {
                        // Remove unscoped / global video GOP options so we can set GOP only for v:0.
                        removeArgWithValue(ep, (t) => t === '-g' || t === '-g:v');
                    }
                    const gFlag = scopeVideo0 ? `-g:v:${videoOutIndex}` : '-g:v';
                    if (ensureArgWithValue(ep, gFlag, String(gop2), (t) => t === gFlag)) added.push(`${gFlag} ${gop2}`);

                    if (added.length > 0) {
                        Variables.applied_qsv_tuning = added.join(' ');
                        Logger.ILog(
                            `Applied QSV tuning params${override ? ' (override)' : ''}: ${Variables.applied_qsv_tuning}`
                        );
                    } else {
                        Logger.DLog('QSV tuning params already present; no changes made');
                    }
                }
            }
        } catch (err) {
            Logger.WLog(`Failed applying QSV tuning params: ${err}`);
        }
    }

    // ===== HDR COLOR METADATA PRESERVATION =====
    // These FFmpeg-level options work with any encoder (QSV, NVENC, libx265, etc.) and ensure
    // HDR10/Dolby Vision color signaling is preserved in the output stream.
    if (isHDR || isDolbyVision) {
        const hdrColorParams = ['-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc'];

        try {
            const ep = video.EncodingParameters;
            if (ep) {
                for (let i = 0; i < hdrColorParams.length; i++) {
                    listAdd(ep, hdrColorParams[i]);
                }
                Variables.applied_hdr_color_params = hdrColorParams.join(' ');
                Logger.ILog(`HDR color metadata params added: ${Variables.applied_hdr_color_params}`);
            } else {
                Logger.WLog('Could not add HDR color params: EncodingParameters not available');
            }
        } catch (err) {
            Logger.WLog(`Failed to add HDR color metadata params: ${err}`);
        }
    }

    // Log the stream filter state (do not mutate the builder model here).
    try {
        const filterList = toEnumerableArray(video.Filter, 2000)
            .map(safeTokenString)
            .filter((x) => x);
        const filtersList = toEnumerableArray(video.Filters, 2000)
            .map(safeTokenString)
            .filter((x) => x);
        const optionalList = toEnumerableArray(video.OptionalFilter, 2000)
            .map(safeTokenString)
            .filter((x) => x);
        Logger.ILog(`ffmpeg.VideoStreams[0].Filter: ${filterList.length ? filterList.join(',') : '(empty)'}`);
        Logger.ILog(`ffmpeg.VideoStreams[0].Filters: ${filtersList.length ? filtersList.join(',') : '(empty)'}`);
        Logger.ILog(
            `ffmpeg.VideoStreams[0].OptionalFilter: ${optionalList.length ? optionalList.join(',') : '(empty)'}`
        );
    } catch (err) {
        Logger.WLog(`Unable to enumerate ffmpeg.VideoStreams[0] filter properties: ${err}`);
    }

    return 1;
}
