import { FfmpegBuilderDefaults } from 'Shared/FfmpegBuilderDefaults';
import { ScriptHelpers } from 'Shared/ScriptHelpers';
import { FfmpegHelpers } from 'Shared/FfmpegHelpers';

/**
 * @description Executes the FFmpeg Builder model but guarantees only one video filter option per output stream by merging all upstream filters into a single `-filter:v:N` argument.
 * @author Vincent Courcelle
 * @revision 23
 * @minimumVersion 25.0.0.0
 * @param {('Automatic'|'On'|'Off')} HardwareDecoding Hardware decoding mode. Automatic enables it when QSV filters/encoders are detected. Default: Automatic.
 * @param {bool} KeepModel Keep the builder model variable after executing. Default: false.
 * @param {bool} WriteFullArgumentsToComment Write the full ffmpeg command-line into the output container `comment` tag (useful for auditing encodes). Default: true.
 * @param {int} MaxCommentLength Max chars for the comment metadata (0 = unlimited). Default: 32000.
 * @output Executed FFmpeg
 * @output Skipped (no changes)
 */
function Script(HardwareDecoding, KeepModel, WriteFullArgumentsToComment, MaxCommentLength) {
    const helpers = new ScriptHelpers();
    const toEnumerableArray = (v, m) => helpers.toEnumerableArray(v, m);
    const safeString = (v) => helpers.safeString(v);
    const clampNumber = (v, min, max) => helpers.clampNumber(v, min, max);
    const truthy = (v) => helpers.truthy(v);
    const secondsToClock = (v) => helpers.secondsToClock(v);
    const hasArg = (l, f) => helpers.hasArg(l, (t) => t.toLowerCase() === String(f || '').toLowerCase());

    const builderDefaults = new FfmpegBuilderDefaults();
    const ffmpegHelpers = new FfmpegHelpers();

    // Shared helpers are imported, but we can alias them if we want to match existing code exactly
    // or just use them directly. The existing code uses `safeTokenString` which is identical to `safeString`.
    const safeTokenString = safeString;

    // Use FfmpegHelpers for common ffmpeg command line manipulation
    const splitCommandLine = (s) => ffmpegHelpers.splitCommandLine(s);
    const mergeFilters = (filterExpressions) => ffmpegHelpers.mergeFilters(filterExpressions);
    const extractAndStripFilterArgs = (tokens, typeChar) => ffmpegHelpers.extractAndStripFilterArgs(tokens, typeChar);
    const extractCodecFromArgs = (tokens) => ffmpegHelpers.extractCodecFromArgs(tokens);
    const stripCodecArgs = (tokens) => ffmpegHelpers.stripCodecArgs(tokens);
    const rewriteStreamIndexTokens = (tokens, typeChar, outIndex) =>
        ffmpegHelpers.rewriteStreamIndexTokens(tokens, typeChar, outIndex);

    function getResultText(result) {
        if (!result) return '';
        let s = '';
        try {
            if (result.output) s += String(result.output) + '\n';
        } catch (err) {}
        try {
            if (result.standardError) s += String(result.standardError) + '\n';
        } catch (err) {}
        try {
            if (result.standardOutput) s += String(result.standardOutput) + '\n';
        } catch (err) {}
        return s;
    }

    function looksLikeQsvEncoderInitFailure(outputText) {
        const s = String(outputText || '').toLowerCase();
        if (!s) return false;
        if (s.indexOf('error while opening encoder') >= 0 && s.indexOf('_qsv') >= 0) return true;
        if (s.indexOf('current profile is unsupported') >= 0 && s.indexOf('_qsv') >= 0) return true;
        if (s.indexOf('some encoding parameters are not supported by the qsv runtime') >= 0) return true;
        if (s.indexOf('low power mode is unsupported') >= 0 && s.indexOf('_qsv') >= 0) return true;
        return false;
    }

    function removeFlagAndValue(tokens, isFlagToRemove) {
        const list = tokens || [];
        const out = [];
        for (let i = 0; i < list.length; i++) {
            const t = String(list[i] || '').trim();
            const lower = t.toLowerCase();
            if (isFlagToRemove(lower)) {
                i++; // skip value token too
                continue;
            }
            out.push(t);
        }
        return out;
    }

    function buildQsvSafeRetryArgs(tokens) {
        function isRemovableQsvOption(lower) {
            // Retry without the "advanced" QSV knobs that are commonly unsupported depending on driver/runtime/hardware.
            if (lower === '-load_plugin') return true;
            if (lower === '-extbrc' || lower.indexOf('-extbrc:') === 0) return true;
            if (lower === '-look_ahead' || lower.indexOf('-look_ahead:') === 0) return true;
            if (lower === '-adaptive_i' || lower.indexOf('-adaptive_i:') === 0) return true;
            if (lower === '-adaptive_b' || lower.indexOf('-adaptive_b:') === 0) return true;
            if (lower === '-bf' || lower.indexOf('-bf:') === 0) return true;
            if (lower === '-refs' || lower.indexOf('-refs:') === 0) return true;
            if (lower === '-profile' || lower.indexOf('-profile:') === 0) return true;
            if (lower === '-low_power' || lower.indexOf('-low_power:') === 0) return true;
            return false;
        }

        return removeFlagAndValue(tokens, isRemovableQsvOption);
    }

    function buildSoftwareFallbackArgs(tokens) {
        const list = tokens || [];
        let out = buildQsvSafeRetryArgs(list);

        // Swap encoder: hevc_qsv -> libx265, h264_qsv -> libx264.
        const videoCodec = String(extractCodecFromArgs(out) || '').toLowerCase();
        const isHevcQsv = videoCodec === 'hevc_qsv';
        const isH264Qsv = videoCodec === 'h264_qsv';
        if (!isHevcQsv && !isH264Qsv) return out;

        // Determine if this looks like HDR/10-bit intent, so we can pick a safer pixel format.
        const argsStr = out.join(' ').toLowerCase();
        const wants10Bit =
            argsStr.indexOf('p010') >= 0 ||
            argsStr.indexOf('main10') >= 0 ||
            argsStr.indexOf('smpte2084') >= 0 ||
            argsStr.indexOf('bt2020') >= 0;

        // Replace -c:v:0 value (preferred), otherwise replace bare -c:v.
        let replacedCodec = false;
        for (let i = 0; i < out.length - 1; i++) {
            const flag = String(out[i] || '').toLowerCase();
            if (flag === '-c:v:0' || flag === '-codec:v:0') {
                out[i + 1] = isHevcQsv ? 'libx265' : 'libx264';
                replacedCodec = true;
                break;
            }
        }
        if (!replacedCodec) {
            for (let i = 0; i < out.length - 1; i++) {
                const flag = String(out[i] || '').toLowerCase();
                if (flag === '-c:v' || flag === '-codec:v') {
                    out[i + 1] = isHevcQsv ? 'libx265' : 'libx264';
                    replacedCodec = true;
                    break;
                }
            }
        }

        // Convert QSV quality knob to CRF as a reasonable fallback.
        let crf = null;
        const cleaned = [];
        for (let i = 0; i < out.length; i++) {
            const t = String(out[i] || '').trim();
            const lower = t.toLowerCase();
            if (lower === '-global_quality' || lower.indexOf('-global_quality:') === 0) {
                const v = i + 1 < out.length ? out[i + 1] : null;
                i++;
                try {
                    const n = parseInt(String(v || '').trim());
                    if (!isNaN(n)) crf = clampNumber(n, 0, 51);
                } catch (err) {}
                continue;
            }
            cleaned.push(t);
        }
        out = cleaned;

        if (crf != null) {
            out.push('-crf:v:0');
            out.push(String(crf));
        }

        // Ensure software encoders aren't fed QSV surfaces.
        for (let i = 0; i < out.length - 1; i++) {
            const flag = String(out[i] || '').toLowerCase();
            if (flag === '-filter:v:0') {
                const filter = String(out[i + 1] || '');
                const lowerFilter = filter.toLowerCase();
                const hasQsvFilters = lowerFilter.indexOf('_qsv') >= 0 || lowerFilter.indexOf('hwupload') >= 0;
                const hasHwdownload = lowerFilter.indexOf('hwdownload') >= 0;
                if (hasQsvFilters && !hasHwdownload) {
                    out[i + 1] = filter + ',hwdownload,format=' + (wants10Bit ? 'p010le' : 'nv12');
                }
                break;
            }
        }

        // Safer pix_fmt for libx265 10-bit HDR: yuv420p10le.
        if (isHevcQsv && wants10Bit) {
            let hasPixFmt = false;
            for (let i = 0; i < out.length; i++) {
                const flag = String(out[i] || '').toLowerCase();
                if (flag === '-pix_fmt') {
                    hasPixFmt = true;
                    break;
                }
            }
            if (!hasPixFmt) {
                out.push('-pix_fmt');
                out.push('yuv420p10le');
            }
        }

        return out;
    }

    function normalizeInputFile(value) {
        if (value === null || value === undefined) return '';
        if (typeof value === 'string') {
            const s = String(value).trim();
            if (!s) return '';
            // Some runner versions may serialize FileFlows input objects as JSON strings.
            if (s[0] === '{' && s.indexOf('"FileName"') >= 0) {
                try {
                    const o = JSON.parse(s);
                    if (o && o.FileName) return String(o.FileName).trim();
                } catch (err) {}
            }
            return s;
        }
        if (typeof value === 'object') {
            try {
                if (value.FileName) return String(value.FileName).trim();
            } catch (err) {}
            try {
                if (value.FullName) return String(value.FullName).trim();
            } catch (err) {}
            try {
                if (value.Path) return String(value.Path).trim();
            } catch (err) {}
        }
        // Fallback: avoid JSON-stringifying objects into -i
        return '';
    }

    function flattenTokenList(value) {
        const items = toEnumerableArray(value, 5000)
            .map(safeTokenString)
            .map((x) => String(x || '').trim())
            .filter((x) => x);
        const out = [];
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            // Some builder nodes store an entire mini command line in a single item.
            if (item.indexOf(' ') >= 0 || item.indexOf('\t') >= 0) {
                const split = splitCommandLine(item);
                for (let j = 0; j < split.length; j++) out.push(split[j]);
            } else {
                out.push(item);
            }
        }
        return out;
    }

    function buildAuditCommandLine(executable, args) {
        const tokens = [helpers.quoteProcessArg(executable)];
        for (let i = 0; i < (args || []).length; i++) tokens.push(helpers.quoteProcessArg(args[i]));
        return tokens.join(' ');
    }

    function extractBareCodecToken(tokens) {
        const list = tokens || [];
        for (let i = 0; i < list.length; i++) {
            const t = String(list[i] || '').trim();
            if (!t) continue;
            if (t[0] === '-') return { codec: '', tokens: list }; // already in flags, no bare codec at front
            if (t.indexOf('=') >= 0) return { codec: '', tokens: list };
            if (/^[0-9]+$/.test(t)) return { codec: '', tokens: list };
            // treat the first non-flag token as a codec token (builder sometimes emits this)
            const out = list.slice(0, i).concat(list.slice(i + 1));
            return { codec: t, tokens: out };
        }
        return { codec: '', tokens: list };
    }

    function stripBareCodecToken(tokens, codec) {
        const c = String(codec || '')
            .trim()
            .toLowerCase();
        if (!c) return tokens || [];
        const out = [];
        for (let i = 0; i < (tokens || []).length; i++) {
            const t = String(tokens[i] || '').trim();
            if (!t) continue;
            if (t.toLowerCase() === c) {
                const prev =
                    i > 0
                        ? String(tokens[i - 1] || '')
                              .trim()
                              .toLowerCase()
                        : '';
                const prevIsCodecFlag = prev === '-c' || prev.indexOf('-c:') === 0;
                if (!prevIsCodecFlag) continue; // drop stray codec token
            }
            out.push(t);
        }
        return out;
    }

    function replaceIndexPlaceholders(tokens, outIndex) {
        const out = [];
        for (let i = 0; i < (tokens || []).length; i++) {
            const t = String(tokens[i] || '');
            out.push(t.replace(/\{index\}/gi, String(outIndex)));
        }
        return out;
    }

    function getSourceTypeIndex(stream) {
        try {
            if (stream && stream.TypeIndex !== undefined && stream.TypeIndex !== null)
                return parseInt(stream.TypeIndex);
        } catch (err) {}
        try {
            const s = stream && stream.Stream ? stream.Stream : null;
            if (s && s.TypeIndex !== undefined && s.TypeIndex !== null) return parseInt(s.TypeIndex);
        } catch (err) {}
        return -1;
    }

    function isImageStream(stream) {
        try {
            if (stream && stream.IsImage === true) return true;
        } catch (err) {}
        try {
            const s = stream && stream.Stream ? stream.Stream : null;
            if (s && s.IsImage === true) return true;
        } catch (err) {}
        return false;
    }

    function isImageCodec(codec) {
        const c = String(codec || '')
            .trim()
            .toLowerCase();
        if (!c) return false;
        // Common attached-picture codecs in containers.
        return (
            c === 'png' || c === 'mjpeg' || c === 'jpeg' || c === 'bmp' || c === 'tiff' || c === 'gif' || c === 'webp'
        );
    }

    function replaceSourcePlaceholders(tokens, stream) {
        const sourceTypeIndex = getSourceTypeIndex(stream);
        const out = [];
        for (let i = 0; i < (tokens || []).length; i++) {
            let t = String(tokens[i] || '');
            if (sourceTypeIndex >= 0) t = t.replace(/\{sourceTypeIndex\}/gi, String(sourceTypeIndex));
            out.push(t);
        }
        return out;
    }

    function stripMapArgs(tokens) {
        // Per-stream token lists sometimes contain their own -map directives (eg audio normalization).
        // Mapping is handled by this executor; keep stream tokens free of -map to avoid extra/invalid mappings.
        const out = [];
        for (let i = 0; i < (tokens || []).length; i++) {
            const t = String(tokens[i] || '').trim();
            const lower = t.toLowerCase();
            if (lower === '-map') {
                i++;
                continue;
            }
            out.push(t);
        }
        return out;
    }

    function detectNeedsQsv(model) {
        function containsQsvFilterExpr(expr) {
            const s = String(expr || '').toLowerCase();
            if (!s) return false;
            if (s.indexOf('vpp_qsv') >= 0) return true;
            if (s.indexOf('scale_qsv') >= 0) return true;
            if (s.indexOf('deinterlace_qsv') >= 0) return true;
            if (s.indexOf('tonemap_qsv') >= 0) return true;
            if (s.indexOf('hwupload') >= 0 || s.indexOf('hwdownload') >= 0) return true;
            return /_qsv(?:=|,|:|$)/i.test(s);
        }

        try {
            const vs = toEnumerableArray(model && model.VideoStreams ? model.VideoStreams : null, 20);
            for (let i = 0; i < vs.length; i++) {
                const v = vs[i];
                if (!v || v.Deleted) continue;
                const codec = String(v.Codec || '').toLowerCase();
                if (codec.indexOf('_qsv') >= 0) return true;
                const sig = [
                    flattenTokenList(v.Filters).join(' '),
                    flattenTokenList(v.OptionalFilter).join(' '),
                    flattenTokenList(v.Filter).join(' '),
                    flattenTokenList(v.EncodingParameters).join(' '),
                    flattenTokenList(v.OptionalEncodingParameters).join(' '),
                    flattenTokenList(v.AdditionalParameters).join(' ')
                ].join(' ');
                if (containsQsvFilterExpr(sig)) return true;
            }
        } catch (err) {}

        return false;
    }

    function getToolPath() {
        try {
            return Flow.GetToolPath('ffmpeg');
        } catch (e) {}
        try {
            return Flow.GetToolPath('FFmpeg');
        } catch (e) {}
        // fallback to common variables
        return Variables['ffmpeg'] || Variables['FFmpeg'] || Variables.ffmpeg || Variables.FFmpeg || '';
    }

    function getStreamSourceCodecLower(stream) {
        try {
            const s = stream && stream.Stream ? stream.Stream : null;
            if (s && s.Codec)
                return String(s.Codec || '')
                    .trim()
                    .toLowerCase();
        } catch (err) {}
        return '';
    }

    function normalizeSourceAudioCodec(codecLower) {
        const s = String(codecLower || '')
            .trim()
            .toLowerCase();
        if (!s) return '';
        if (s.indexOf('eac3') >= 0 || s.indexOf('e-ac-3') >= 0 || s.indexOf('eac-3') >= 0) return 'eac3';
        if (s.indexOf('ac3') >= 0) return 'ac3';
        if (s.indexOf('aac') >= 0) return 'aac';
        if (s.indexOf('flac') >= 0) return 'flac';
        if (s.indexOf('alac') >= 0) return 'alac';
        if (s.indexOf('pcm_s16le') >= 0) return 'pcm_s16le';
        if (s.indexOf('pcm_s24le') >= 0) return 'pcm_s24le';
        if (s.indexOf('pcm_s32le') >= 0) return 'pcm_s32le';
        if (s.indexOf('pcm_f32le') >= 0) return 'pcm_f32le';
        if (s.indexOf('pcm_f64le') >= 0) return 'pcm_f64le';
        return '';
    }

    function chooseAudioCodecForFilters(stream, outputExtension) {
        const override = String(Variables['FFmpegExecutor.AudioFilterFallbackCodec'] || '').trim();
        if (override) return override;

        const sourceCodec = normalizeSourceAudioCodec(getStreamSourceCodecLower(stream));
        if (sourceCodec) return sourceCodec;

        const ext = String(outputExtension || '')
            .trim()
            .toLowerCase();
        if (ext === 'mkv') return 'eac3';
        if (ext === 'mp4' || ext === 'm4v' || ext === 'mov') return 'aac';
        return 'aac';
    }

    function stripExistingCommentMetadata(tokens) {
        // Remove pairs like: -metadata comment=...
        const out = [];
        for (let i = 0; i < (tokens || []).length; i++) {
            const t = String(tokens[i] || '').trim();
            if (t.toLowerCase() !== '-metadata') {
                out.push(t);
                continue;
            }
            const val = i + 1 < tokens.length ? String(tokens[i + 1] || '') : '';
            if (/^comment=/i.test(val || '')) {
                i++;
                continue;
            }
            out.push(t);
            if (i + 1 < tokens.length) {
                out.push(tokens[i + 1]);
                i++;
            }
        }
        return out;
    }

    function getOutputExtension(model) {
        const ext = String(model && model.Extension ? model.Extension : '').trim();
        if (ext) return ext.replace(/^\\./, '');
        // fallback to current file extension
        try {
            const varFile = Variables && Variables.file ? Variables.file : null;
            const fn = String(Flow.WorkingFileName || (varFile ? varFile.Name : '') || '');
            const idx = fn.lastIndexOf('.');
            if (idx > 0) return fn.substring(idx + 1);
        } catch (err) {}
        return 'mkv';
    }

    function getStreamIndexString(stream) {
        try {
            const s = stream && stream.Stream ? stream.Stream : null;
            if (s && s.IndexString) return String(s.IndexString);
        } catch (err) {}
        // fallback: inputFileIndex:type:typeIndex
        try {
            const s = stream && stream.Stream ? stream.Stream : null;
            if (
                s &&
                s.InputFileIndex !== undefined &&
                s.InputFileIndex !== null &&
                s.TypeIndex !== undefined &&
                s.TypeIndex !== null &&
                s.Type
            ) {
                const type = String(s.Type || '').toLowerCase();
                let typeChar = 'v';
                if (type.indexOf('audio') >= 0) typeChar = 'a';
                else if (type.indexOf('subtitle') >= 0) typeChar = 's';
                return `${s.InputFileIndex}:${typeChar}:${s.TypeIndex}`;
            }
        } catch (err) {}
        return '';
    }

    function shouldExecute(model) {
        if (!model) return false;
        if (model.ForceEncode) return true;
        if (truthy(Variables.ForceEncode)) return true;
        if (truthy(model.RemoveAttachments)) return true;

        const streams = []
            .concat(toEnumerableArray(model.VideoStreams, 50))
            .concat(toEnumerableArray(model.AudioStreams, 200))
            .concat(toEnumerableArray(model.SubtitleStreams, 200));

        for (let i = 0; i < streams.length; i++) {
            const s = streams[i];
            if (!s) continue;
            if (s.Deleted) return true;
            if (flattenTokenList(s.EncodingParameters).length) return true;
            if (flattenTokenList(s.OptionalEncodingParameters).length) return true;
            if (flattenTokenList(s.AdditionalParameters).length) return true;
            if (flattenTokenList(s.Filters).length) return true;
            if (flattenTokenList(s.OptionalFilter).length) return true;
            if (flattenTokenList(s.Filter).length) return true;
            if (s.Language || s.Title || s.IsDefault === true) return true;
        }

        if (flattenTokenList(model.CustomParameters).length) return true;
        if (flattenTokenList(model.MetadataParameters).length) return true;

        return false;
    }

    function tryGetDurationSeconds() {
        const metadata = helpers.getVideoMetadata();
        if (metadata.duration > 0) return metadata.duration;
        return 0;
    }

    function createFfmpegProgressHandler(durationSeconds) {
        let duration = parseFloat(durationSeconds || 0);
        let lastPercent = -1;
        let lastUpdateMs = 0;
        let lastOutSeconds = 0;
        let lastFps = NaN;
        let lastSpeed = NaN;
        let lastInfoUpdateMs = 0;

        function updatePercent(percent, force) {
            const p = clampNumber(percent, 0, 100);
            const now = Date.now();
            const shouldUpdate = force || (p !== lastPercent && now - lastUpdateMs >= 750);
            if (!shouldUpdate) return;
            lastPercent = p;
            lastUpdateMs = now;
            try {
                Flow.PartPercentageUpdate(p);
            } catch (err) {}
        }

        function tryUpdateFromSeconds(seconds) {
            if (!duration || duration <= 0) return;
            if (seconds === null || seconds === undefined) return;
            const s = parseFloat(seconds);
            if (isNaN(s) || s < 0) return;
            lastOutSeconds = s;
            updatePercent((100.0 / duration) * s, false);
        }

        function maybeUpdateAdditionalInfo(force) {
            const now = Date.now();
            const throttleOk = force || now - lastInfoUpdateMs >= 1000;
            if (!throttleOk) return;
            lastInfoUpdateMs = now;

            let speedParts = [];
            if (!isNaN(lastFps) && lastFps > 0) speedParts.push(`${lastFps.toFixed(1)} fps`);
            if (!isNaN(lastSpeed) && lastSpeed > 0) speedParts.push(`(${lastSpeed.toFixed(2)}x)`);

            if (speedParts.length > 0) {
                try {
                    if (typeof Flow.AdditionalInfoRecorder === 'function') {
                        Flow.AdditionalInfoRecorder('Speed', speedParts.join(' '), 1);
                    }
                } catch (err) {}
            }

            if (duration > 0 && lastOutSeconds >= 0 && !isNaN(lastSpeed) && lastSpeed > 0) {
                const remaining = Math.max(0, duration - lastOutSeconds);
                const etaSeconds = remaining / lastSpeed;
                try {
                    if (typeof Flow.AdditionalInfoRecorder === 'function') {
                        Flow.AdditionalInfoRecorder('Time Left', secondsToClock(etaSeconds), 2);
                    }
                } catch (err) {}
            }
        }

        function maybeSetDurationFromLine(line) {
            if (duration && duration > 0) return;
            const m = String(line || '').match(/Duration:\s*([0-9:.]+)/i);
            if (!m) return;
            const d = helpers.parseDurationSeconds(m[1]);
            if (d > 0) duration = d;
        }

        function handleLine(line) {
            const s = String(line || '');
            if (!s) return;

            maybeSetDurationFromLine(s);

            // -progress style output: out_time_ms=12345678
            let m = s.match(/out_time_ms=([0-9]+)/i);
            if (m) {
                const ms = parseInt(m[1], 10);
                if (!isNaN(ms) && ms >= 0) tryUpdateFromSeconds(ms / 1000000.0);
                maybeUpdateAdditionalInfo(false);
                return;
            }

            // -progress style output: out_time_us=12345678
            m = s.match(/out_time_us=([0-9]+)/i);
            if (m) {
                const us = parseInt(m[1], 10);
                if (!isNaN(us) && us >= 0) tryUpdateFromSeconds(us / 1000000.0);
                maybeUpdateAdditionalInfo(false);
                return;
            }

            // -progress style output: out_time=00:00:12.34
            m = s.match(/out_time=([0-9:.]+)/i);
            if (m) {
                tryUpdateFromSeconds(helpers.parseDurationSeconds(m[1]));
                maybeUpdateAdditionalInfo(false);
                return;
            }

            // -progress style output: fps=47.3
            m = s.match(/fps=\s*([0-9.]+)/i);
            if (m) {
                const fps = parseFloat(m[1]);
                if (!isNaN(fps) && fps >= 0) lastFps = fps;
                maybeUpdateAdditionalInfo(false);
                return;
            }

            // -progress style output: speed=1.28x
            m = s.match(/speed=\s*([0-9.]+)x/i);
            if (m) {
                const sp = parseFloat(m[1]);
                if (!isNaN(sp) && sp >= 0) lastSpeed = sp;
                maybeUpdateAdditionalInfo(false);
                return;
            }

            // -stats style output: time=00:00:12.34
            m = s.match(/time=([.:0-9]+)/i);
            if (m) {
                tryUpdateFromSeconds(helpers.parseDurationSeconds(m[1]));
                maybeUpdateAdditionalInfo(false);
                return;
            }

            // Completion markers
            if (s.indexOf('progress=end') >= 0) {
                updatePercent(100, true);
                maybeUpdateAdditionalInfo(true);
            }
        }

        function complete() {
            updatePercent(100, true);
            maybeUpdateAdditionalInfo(true);
        }

        return { handleLine, complete };
    }

    function tryClearModel(keep) {
        if (keep) return;
        try {
            Variables.FfmpegBuilderModel = null;
        } catch (err) {}
        try {
            delete Variables.FfmpegBuilderModel;
        } catch (err) {}
        try {
            if (typeof Variables.Remove === 'function') Variables.Remove('FfmpegBuilderModel');
        } catch (err) {}
        try {
            if (typeof Variables.Remove === 'function') Variables.Remove('FFmpegBuilderModel');
        } catch (err) {}
    }

    // ===== VALIDATE MODEL =====
    const model = Variables.FfmpegBuilderModel || Variables['FFmpegBuilderModel'];
    if (!model) {
        Logger.ELog('FFmpeg Builder model not found. Place this node after "FFmpeg Builder: Start".');
        return -1;
    }

    // ===== SKIP IF NO WORK =====
    if (!Variables.AutoQuality_AdaptivePlan && !shouldExecute(model)) {
        Logger.ILog('FFmpeg Builder Executor (Single Filter): no changes detected; skipping encode.');
        tryClearModel(KeepModel);
        return 2;
    }

    // ===== TOOL PATH =====
    const ffmpegPath = String(getToolPath() || '').trim();
    if (!ffmpegPath) {
        Logger.ELog('FFmpeg not found. Ensure the FFmpeg tool is configured.');
        return -1;
    }

    HardwareDecoding = String(HardwareDecoding || 'Automatic');
    KeepModel = truthy(KeepModel);
    WriteFullArgumentsToComment =
        WriteFullArgumentsToComment === undefined || WriteFullArgumentsToComment === null
            ? true
            : truthy(WriteFullArgumentsToComment);
    MaxCommentLength = parseInt(MaxCommentLength || 32000);
    if (isNaN(MaxCommentLength) || MaxCommentLength < 0) MaxCommentLength = 32000;

    // ===== INPUT FILES =====
    let inputFiles = toEnumerableArray(model.InputFiles, 20)
        .map(normalizeInputFile)
        .filter((x) => x);
    if (inputFiles.length === 0) {
        const current =
            Variables.file && Variables.file.FullName
                ? String(Variables.file.FullName)
                : String(Flow.WorkingFile || '');
        if (!current) {
            Logger.ELog('No input file found');
            return -1;
        }
        inputFiles = [current];
    }

    // ===== OUTPUT FILE =====
    const outExt = getOutputExtension(model);
    let outFile = `${Flow.TempPath}/${Flow.NewGuid()}.${outExt}`;

    // Some files have "attached picture" streams (cover art / logos) which FFmpeg Builder exposes as additional
    // video streams. Unscoped encoder options (eg `-bf 7`) can unintentionally apply to those streams and cause
    // FFmpeg to fail (eg MJPEG does not support B-frames). When multiple output video streams exist, force-scope
    // common encoder options to the current output stream index.
    const modelVideoStreams = toEnumerableArray(model.VideoStreams, 50);
    let sizePlan = null;
    let originalInput = -1;
    if (Variables.AutoQuality_AdaptivePlan) {
        try {
            sizePlan = JSON.parse(String(Variables.AutoQuality_AdaptivePlan));
            const primary = modelVideoStreams[0];
            const original = helpers.originalSourcePath(Variables['file.Orig.FullName'], Variables.file);
            if (
                !truthy(Variables.AutoQuality_Validated) ||
                !primary ||
                primary.Deleted ||
                isImageStream(primary) ||
                sizePlan.source !== original ||
                helpers.fileStamp(original) !== sizePlan.sourceStamp ||
                !(sizePlan.maxBytes > 0) ||
                !(sizePlan.sizePriority === true
                    ? sizePlan.minimum === 0
                    : sizePlan.minimum >= 90 && sizePlan.minimum <= 99) ||
                !sizePlan.candidates.length ||
                sizePlan.candidates[0].crf !== Number(Variables.AutoQuality_CRF) ||
                sizePlan.signature !== ffmpegHelpers.videoSettingsSignature(primary, toEnumerableArray, safeString) ||
                sizePlan.candidates.some(
                    (c, i) =>
                        !(c.score >= sizePlan.minimum) ||
                        !(c.crf >= 1 && c.crf <= 51) ||
                        (i > 0 && c.crf <= sizePlan.candidates[i - 1].crf)
                )
            ) {
                throw new Error('The original source or measured video settings changed');
            }
            originalInput = inputFiles.indexOf(original);
            if (originalInput < 0) {
                originalInput = inputFiles.length;
                inputFiles.push(original);
            }
        } catch (e) {
            Logger.ELog('Size retry plan rejected: ' + String(e));
            return -1;
        }
    }
    function videoInputMap(stream, modelIndex) {
        if (sizePlan && modelIndex === 0) return `${originalInput}:v:0`;
        return getStreamIndexString(stream);
    }

    let outputVideoStreamCount = 0;
    for (let i = 0; i < modelVideoStreams.length; i++) {
        const v = modelVideoStreams[i];
        if (!v || v.Deleted) continue;
        outputVideoStreamCount++;
    }
    const hasMultipleOutputVideoStreams = outputVideoStreamCount > 1;
    try {
        Variables.output_video_stream_count = outputVideoStreamCount;
    } catch (err) {}

    // ===== GLOBAL ARGS =====
    // Match FFmpeg Builder executor defaults as closely as possible.
    // Note: These are placed before inputs so they apply as input options.
    let args = builderDefaults.ApplyFfmpegBuilderExecutorDefaults([]);

    // Include model custom parameters early so input options (probesize/analyzeduration/etc) still apply.
    const customTokens0 = flattenTokenList(model.CustomParameters);
    if (customTokens0.length) args = args.concat(customTokens0);

    // Hardware decoding: keep it minimal and only auto-enable QSV when needed.
    const needQsv = detectNeedsQsv(model);
    const hwMode = (HardwareDecoding || 'Automatic').toLowerCase();
    const hwAllowed = hwMode !== 'off' && (hwMode === 'on' || (hwMode === 'automatic' && needQsv));
    const hasHwaccelAlready = args.some((t) => /^-hwaccel(?::|$)/i.test(String(t || '')));
    const hasInitHw = args.some((t) => String(t || '').toLowerCase() === '-init_hw_device');

    if (hwAllowed && needQsv) {
        if (!hasInitHw) args = args.concat(['-init_hw_device', 'qsv=gpu', '-filter_hw_device', 'gpu']);
    }

    // Inputs
    for (let i = 0; i < inputFiles.length; i++) {
        if (hwAllowed && needQsv && !hasHwaccelAlready) {
            const decoded = {};
            for (let j = 0; j < modelVideoStreams.length; j++) {
                const v = modelVideoStreams[j];
                if (!v || v.Deleted || isImageStream(v) || !detectNeedsQsv({ VideoStreams: [v] })) continue;
                const index = /^([0-9]+):((?:v:)?[0-9]+)\??$/.exec(videoInputMap(v, j));
                if (!index || parseInt(index[1]) !== i || decoded[index[2]]) continue;
                args = args.concat([`-hwaccel:${index[2]}`, 'qsv', `-hwaccel_output_format:${index[2]}`, 'qsv']);
                decoded[index[2]] = true;
            }
        }
        args = args.concat(['-i', inputFiles[i]]);
    }

    // ===== STREAMS =====
    function scopeTokenToStream(token, typeChar, outIndex) {
        const t = String(token || '').trim();
        if (!t) return t;
        const tc = String(typeChar || '').toLowerCase();
        if (!tc) return t;

        // Already fully scoped (eg -bf:v:0)
        if (t.toLowerCase().indexOf(`:${tc}:`) >= 0) return t;

        // Partially scoped (eg -g:v, -preset:v)
        if (t.toLowerCase().indexOf(`:${tc}`) >= 0) return `${t}:${outIndex}`;

        // Unscoped
        return `${t}:${tc}:${outIndex}`;
    }

    function scopeCommonEncoderOptions(tokens, typeChar, outIndex) {
        const tc = String(typeChar || '').toLowerCase();
        if (tc !== 'v') return tokens || [];
        if (!hasMultipleOutputVideoStreams) return tokens || [];

        // Only scope a small set of common options that are known to break when they "bleed" into attached picture streams.
        const shouldScope = {
            '-bf': true,
            '-refs': true,
            '-adaptive_i': true,
            '-adaptive_b': true,
            '-look_ahead': true,
            '-look_ahead_depth': true,
            '-extbrc': true,
            '-g': true,
            '-g:v': true,
            '-pix_fmt': true,
            '-pix_fmt:v': true,
            '-preset': true,
            '-preset:v': true,
            '-global_quality': true,
            '-global_quality:v': true,
            '-low_power': true,
            '-low_power:v': true
        };

        const out = [];
        for (let i = 0; i < (tokens || []).length; i++) {
            const tok = String(tokens[i] || '').trim();
            if (!tok) continue;
            const lower = tok.toLowerCase();
            if (shouldScope[lower]) out.push(scopeTokenToStream(tok, typeChar, outIndex));
            else out.push(tok);
        }
        return out;
    }

    function isAc3FamilyCodec(codec) {
        const c = String(codec || '')
            .trim()
            .toLowerCase();
        return c === 'ac3' || c === 'eac3';
    }

    function isAudioChannelCountFlag(token) {
        const t = String(token || '')
            .trim()
            .toLowerCase();
        return t === '-ac' || t === '-ac:a' || t.indexOf('-ac:a:') === 0;
    }

    function getAudioChannelCount(stream) {
        try {
            if (stream && stream.Channels > 0) return parseInt(stream.Channels);
        } catch (err) {}
        try {
            const s = stream && stream.Stream ? stream.Stream : null;
            if (s && s.Channels > 0) return parseInt(s.Channels);
        } catch (err) {}
        return 0;
    }

    function ensureAc3CompatibleChannels(tokens, codec, stream, outIndex) {
        if (!isAc3FamilyCodec(codec)) return tokens || [];

        const out = [];
        let found = false;
        let changed = false;
        for (let i = 0; i < (tokens || []).length; i++) {
            const t = String(tokens[i] || '').trim();
            if (!isAudioChannelCountFlag(t)) {
                out.push(t);
                continue;
            }

            found = true;
            out.push(t);
            const value = i + 1 < tokens.length ? String(tokens[i + 1] || '').trim() : '';
            const count = parseInt(value);
            if (!isNaN(count) && count > 6) {
                out.push('6');
                changed = true;
            } else {
                out.push(value);
            }
            i++;
        }

        const sourceChannels = getAudioChannelCount(stream);
        if (!found && sourceChannels > 6) {
            out.push(`-ac:a:${outIndex}`);
            out.push('6');
            changed = true;
        }

        if (changed) {
            Logger.WLog(
                `Audio stream a:${outIndex} uses ${codec}; limiting output channels to 5.1 because FFmpeg's ${codec} encoder does not support 7.1.`
            );
        }

        return out;
    }

    function resolveSubtitleCodec(codec, sourceCodec, outputExtension, outIndex) {
        const current = String(codec || 'copy').trim();
        const currentLower = current.toLowerCase();
        const sourceLower = String(sourceCodec || '')
            .trim()
            .toLowerCase();
        const effective = currentLower === 'copy' ? sourceLower : currentLower;
        const ext = String(outputExtension || '')
            .trim()
            .toLowerCase();
        if (!effective || !ext) return current || 'copy';

        if ((ext === 'mkv' || ext === 'mka' || ext === 'mks') && (effective === 'mov_text' || effective === 'tx3g')) {
            Logger.WLog(
                `Subtitle stream s:${outIndex} uses '${effective}', which is unsupported in ${ext}; converting to 'srt'.`
            );
            return 'srt';
        }
        if ((ext === 'mp4' || ext === 'm4v' || ext === 'mov') && /^(srt|subrip|ass|ssa|webvtt|text)$/.test(effective)) {
            Logger.WLog(
                `Subtitle stream s:${outIndex} uses '${effective}', which is unsupported in ${ext}; converting to 'mov_text'.`
            );
            return 'mov_text';
        }
        if (ext === 'webm' && /^(mov_text|tx3g|srt|subrip|ass|ssa|text)$/.test(effective)) {
            Logger.WLog(
                `Subtitle stream s:${outIndex} uses '${effective}', which is unsupported in ${ext}; converting to 'webvtt'.`
            );
            return 'webvtt';
        }
        return current || 'copy';
    }

    function buildStream(typeChar, stream, outIndex) {
        const filterExpressions = [];
        const filtersFromModel = []
            .concat(flattenTokenList(stream.Filter))
            .concat(flattenTokenList(stream.Filters))
            .concat(flattenTokenList(stream.OptionalFilter));
        for (let i = 0; i < filtersFromModel.length; i++) filterExpressions.push(filtersFromModel[i]);

        let tokens = [];
        const ep = flattenTokenList(stream.EncodingParameters);
        const oep = flattenTokenList(stream.OptionalEncodingParameters);
        const ap = flattenTokenList(stream.AdditionalParameters);
        for (let i = 0; i < ep.length; i++) tokens.push(ep[i]);
        for (let i = 0; i < ap.length; i++) tokens.push(ap[i]);
        // Optional encoding parameters are only meaningful when encoding is actually happening.
        if (ep.length || ap.length || filtersFromModel.length) {
            for (let i = 0; i < oep.length; i++) tokens.push(oep[i]);
        }

        tokens = rewriteStreamIndexTokens(tokens, typeChar, outIndex);
        tokens = scopeCommonEncoderOptions(tokens, typeChar, outIndex);
        tokens = replaceIndexPlaceholders(tokens, outIndex);
        tokens = replaceSourcePlaceholders(tokens, stream);
        tokens = stripMapArgs(tokens);

        // Extract filters encoded as args (-vf/-filter:v:* or -af/-filter:a:*)
        const stripped = extractAndStripFilterArgs(tokens, typeChar);
        tokens = stripped.tokens;
        for (let i = 0; i < stripped.filters.length; i++) filterExpressions.push(stripped.filters[i]);
        const filterChain = mergeFilters(filterExpressions);

        // Determine codec, then strip codec args from tokens so we can re-add a single correct -c:*:*.
        const codecFromArgs = extractCodecFromArgs(tokens);
        const bare = extractBareCodecToken(tokens);
        tokens = bare.tokens;
        const streamCodec = stream && stream.Codec ? String(stream.Codec).trim() : '';
        // Some codecs (like PGS/DVD subs) are decoder-only names; we shouldn't try to use them as encoders.
        const isDecoderOnly = /^(hdmv_pgs_subtitle|dvd_subtitle|dvb_subtitle)$/i.test(streamCodec);
        const acceptStreamCodec = streamCodec && streamCodec.indexOf('-') === -1 && !isDecoderOnly;
        let codec = String(codecFromArgs || bare.codec || (acceptStreamCodec ? streamCodec : '') || 'copy').trim();

        const sourceCodec = stream.Stream ? String(stream.Stream.Codec || '').toLowerCase() : '';
        if (typeChar === 'v' && !ep.length && !ap.length && !filterChain && codec.toLowerCase() === sourceCodec) {
            codec = 'copy';
        }
        if (typeChar === 's') {
            if (!ep.length && !ap.length && !filterChain && !codecFromArgs && !bare.codec) {
                codec = 'copy';
            }
            const subSourceCodec = sourceCodec || streamCodec.toLowerCase();
            codec = resolveSubtitleCodec(codec, subSourceCodec, outExt, outIndex);
        }

        if (filterChain && codec.toLowerCase() === 'copy') {
            const tc = String(typeChar || '')
                .trim()
                .toLowerCase();
            if (tc === 'a') {
                const fallback = String(chooseAudioCodecForFilters(stream, outExt) || '').trim();
                if (!fallback || fallback.toLowerCase() === 'copy') {
                    Logger.ELog(
                        `Filters are present for a:${outIndex} but codec is copy; no fallback codec is configured.`
                    );
                    return { ok: false, reason: 'copy-with-filters' };
                }
                Logger.WLog(
                    `Filters are present for a:${outIndex} but codec is copy; using '${fallback}' to allow filtering.`
                );
                codec = fallback;
            } else {
                Logger.ELog(
                    `Filters are present for ${typeChar}:${outIndex} but codec is copy; cannot filter with stream copy.`
                );
                return { ok: false, reason: 'copy-with-filters' };
            }
        }

        tokens = stripCodecArgs(tokens);
        tokens = stripBareCodecToken(tokens, codec);
        if (String(typeChar || '').toLowerCase() === 'a') {
            tokens = ensureAc3CompatibleChannels(tokens, codec, stream, outIndex);
        }
        return { ok: true, codec, tokens, filterChain };
    }

    function addStreamMetadata(typeChar, stream, outIndex, preserveDisposition) {
        try {
            if (stream.Language)
                args = args.concat([`-metadata:s:${typeChar}:${outIndex}`, `language=${String(stream.Language)}`]);
        } catch (err) {}
        try {
            if (stream.Title)
                args = args.concat([`-metadata:s:${typeChar}:${outIndex}`, `title=${String(stream.Title)}`]);
        } catch (err) {}
        if (preserveDisposition) return;
        try {
            if (stream.IsDefault === true) args = args.concat([`-disposition:${typeChar}:${outIndex}`, 'default']);
            else if (stream.IsDefault === false) args = args.concat([`-disposition:${typeChar}:${outIndex}`, '0']);
        } catch (err) {}
    }

    // Video streams
    const videoStreams = toEnumerableArray(model.VideoStreams, 20);
    let outV = 0;
    for (let i = 0; i < videoStreams.length; i++) {
        const v = videoStreams[i];
        if (!v || v.Deleted) continue;
        const imageStream = isImageStream(v);
        const idx = videoInputMap(v, i);
        if (!idx) {
            Logger.ELog('Could not determine video stream map index');
            return -1;
        }
        args = args.concat(['-map', idx]);
        let built =
            outV === 0 && Variables.AutoQuality_CRF === 'copy'
                ? { ok: true, codec: 'copy', tokens: [], filterChain: '' }
                : buildStream('v', v, outV);
        if (!built.ok) return -1;

        // Attached pictures / cover art streams can be very poorly tagged (missing pix_fmt, crazy fps, etc).
        // If we don't need to filter them, prefer stream copy instead of re-encoding to avoid decode failures.
        const likelyArtwork =
            imageStream ||
            (outV > 0 && (isImageCodec(built.codec) || isImageCodec(v.Codec) || isImageCodec(v.CodecName)));
        if (likelyArtwork && !built.filterChain) {
            built = {
                ok: true,
                codec: 'copy',
                tokens: [],
                filterChain: ''
            };
        }

        if (sizePlan && outV > 0 && built.codec !== 'copy') {
            Logger.ELog('Adaptive size retries require copied secondary video tracks.');
            return -1;
        }
        args = args.concat([`-c:v:${outV}`, built.codec || 'copy']);
        if (built.tokens.length) args = args.concat(built.tokens);
        if (built.filterChain) args = args.concat([`-filter:v:${outV}`, built.filterChain]);
        addStreamMetadata('v', v, outV, likelyArtwork);
        outV++;
    }

    // Audio streams
    const audioStreams = toEnumerableArray(model.AudioStreams, 200);
    let outA = 0;
    for (let i = 0; i < audioStreams.length; i++) {
        const a = audioStreams[i];
        if (!a || a.Deleted) continue;
        const idx = getStreamIndexString(a);
        if (!idx) {
            Logger.ELog('Could not determine audio stream map index');
            return -1;
        }
        args = args.concat(['-map', idx]);
        const built = buildStream('a', a, outA);
        if (!built.ok) return -1;
        args = args.concat([`-c:a:${outA}`, built.codec || 'copy']);
        if (built.tokens.length) args = args.concat(built.tokens);
        if (built.filterChain) args = args.concat([`-filter:a:${outA}`, built.filterChain]);
        addStreamMetadata('a', a, outA);
        outA++;
    }

    // Subtitle streams
    const subtitleStreams = toEnumerableArray(model.SubtitleStreams, 200);
    let outS = 0;
    for (let i = 0; i < subtitleStreams.length; i++) {
        const s = subtitleStreams[i];
        if (!s || s.Deleted) continue;
        const idx = getStreamIndexString(s);
        if (!idx) {
            Logger.ELog('Could not determine subtitle stream map index');
            return -1;
        }
        args = args.concat(['-map', idx]);
        const built = buildStream('s', s, outS);
        if (!built.ok) return -1;
        args = args.concat([`-c:s:${outS}`, built.codec || 'copy']);
        if (built.tokens.length) args = args.concat(built.tokens);
        addStreamMetadata('s', s, outS);
        outS++;
    }

    // Attachments (fonts, etc) - mimic builder default behavior unless explicitly disabled.
    if (!truthy(model.RemoveAttachments)) {
        args = args.concat(['-map', '0:t?', '-c:t', 'copy']);
    }

    // Metadata parameters from model (but avoid double comment tags when we write our own).
    const metadataTokens0 = flattenTokenList(model.MetadataParameters);
    if (metadataTokens0.length) args = args.concat(stripExistingCommentMetadata(metadataTokens0));

    // Builder commonly appends this; keep it unless caller already set it.
    if (!hasArg(args, '-strict')) args = args.concat(['-strict', 'experimental']);

    function limitAuditComment(comment) {
        if (MaxCommentLength > 0 && comment.length > MaxCommentLength) {
            Logger.WLog(`Comment metadata truncated to ${MaxCommentLength} chars`);
            return comment.substring(0, Math.max(0, MaxCommentLength - 20)) + '\n[truncated]';
        }
        return comment;
    }

    // Write full ffmpeg command line into comment metadata for auditing.
    if (WriteFullArgumentsToComment) {
        const auditLine = buildAuditCommandLine(ffmpegPath, args.concat([outFile]));
        args = args.concat(['-metadata', `comment=${limitAuditComment(auditLine)}`]);
    }

    // Output
    args.push(outFile);

    // ===== LOG + EXECUTE =====
    const argsLine = (args || []).map((x) => helpers.quoteProcessArg(x)).join(' ');
    const audit = buildAuditCommandLine(ffmpegPath, args);
    Variables['FFmpegExecutor.LastCommandLine'] = audit;
    Variables['FFmpegExecutor.LastArgumentsLine'] = argsLine;

    Logger.ILog('FFmpeg.Arguments:\n' + argsLine);

    const timeout = model.TimeoutSeconds && model.TimeoutSeconds > 0 ? model.TimeoutSeconds : 0;

    // Use ExecuteArgs to stream stderr and update UI progress like the built-in FFmpeg Builder Executor.
    let executeArgs;
    try {
        executeArgs = new ExecuteArgs();
    } catch (err) {
        executeArgs = null;
    }

    let durationSeconds = tryGetDurationSeconds();
    if (!durationSeconds || durationSeconds <= 0) {
        // Some flows don't run the Video File node, so Duration variables may be missing.
        // Do a fast probe to get Duration from ffmpeg headers so progress still works.
        durationSeconds = helpers.probeDurationSeconds(ffmpegPath, inputFiles.length ? inputFiles[0] : '');
    }
    const progress = createFfmpegProgressHandler(durationSeconds);
    try {
        Flow.PartPercentageUpdate(0);
    } catch (err) {}

    let result;
    if (executeArgs) {
        executeArgs.command = ffmpegPath;
        executeArgs.argumentList = args;
        try {
            if (timeout > 0) executeArgs.timeout = timeout;
        } catch (err) {}
        try {
            if (timeout > 0) executeArgs.Timeout = timeout;
        } catch (err) {}
        try {
            if (timeout > 0) executeArgs.TimeoutSeconds = timeout;
        } catch (err) {}

        try {
            executeArgs.add_Error((line) => {
                progress.handleLine(line);
            });
        } catch (err) {}
        try {
            executeArgs.add_Output((line) => {
                progress.handleLine(line);
            });
        } catch (err) {}

        result = Flow.Execute(executeArgs);
    } else {
        // Fallback: no streaming support available in this runner; execute normally (no progress).
        result = Flow.Execute({ command: ffmpegPath, argumentList: args, timeout: timeout });
    }

    if (!result || result.exitCode !== 0) {
        const originalText = getResultText(result);
        if (looksLikeQsvEncoderInitFailure(originalText) && truthy(Variables.AutoQuality_Validated)) {
            Logger.ELog('The tested QSV settings failed. Run Auto Quality again with supported encoder settings.');
            return -1;
        }
        if (looksLikeQsvEncoderInitFailure(originalText)) {
            Logger.WLog(
                'Detected QSV encoder init failure. Retrying without advanced QSV encoder options (profile/low_power/lookahead/extbrc/bframes/refs).'
            );

            const retryArgs = buildQsvSafeRetryArgs(args);
            const retryResult = Flow.Execute({ command: ffmpegPath, argumentList: retryArgs, timeout: timeout });
            if (retryResult && retryResult.exitCode === 0) {
                progress.complete();
                Flow.SetWorkingFile(outFile);
                tryClearModel(KeepModel);
                return 1;
            }

            // Default: do NOT fall back to software (too slow for many setups).
            // Opt-in via variable; keep legacy DisableSoftwareFallback for backward compatibility with earlier revision.
            const disableSoftwareFallback = truthy(Variables['FFmpegExecutor.DisableSoftwareFallbackOnQsvFailure']);
            const enableSoftwareFallback = truthy(Variables['FFmpegExecutor.EnableSoftwareFallbackOnQsvFailure']);
            if (!disableSoftwareFallback && enableSoftwareFallback) {
                Logger.WLog(
                    'QSV encoder init still failing after retry. Falling back to software encoder (libx265/libx264) for the main video stream.'
                );
                const softwareArgs = buildSoftwareFallbackArgs(retryArgs);
                const softwareResult = Flow.Execute({
                    command: ffmpegPath,
                    argumentList: softwareArgs,
                    timeout: timeout
                });
                if (softwareResult && softwareResult.exitCode === 0) {
                    progress.complete();
                    Flow.SetWorkingFile(outFile);
                    tryClearModel(KeepModel);
                    return 1;
                }

                // Preserve the most recent failure result (software fallback preferred over retry, then original)
                // so that diagnostic logging below reflects the last attempt that actually failed.
                result = softwareResult || retryResult || result;
            } else {
                // Preserve the retry failure result (if any) over the original so logging reflects the latest attempt.
                result = retryResult || result;
            }
        }

        const code = result ? result.exitCode : -1;
        Logger.ELog(`FFmpeg failed (exitCode=${code}).`);
        const text = getResultText(result);
        if (text) Logger.ELog(String(text).substring(0, 20000));
        return -1;
    }

    if (sizePlan) {
        const attempts = [];
        const baseArgs = args.slice();
        for (let i = 0; i < sizePlan.candidates.length; i++) {
            const candidate = sizePlan.candidates[i];
            if (helpers.fileStamp(sizePlan.source) !== sizePlan.sourceStamp) {
                Logger.ELog('Original source changed during size validation.');
                return -1;
            }
            if (i > 0) {
                outFile = `${Flow.TempPath}/${Flow.NewGuid()}.${outExt}`;
                args = ffmpegHelpers.setPrimaryVideoQuality(baseArgs, candidate.crf, sizePlan.qualityArg);
                args[args.length - 1] = outFile;
                // Replace the audit comment so it records this attempt's quality and output.
                args = stripExistingCommentMetadata(args);
                if (WriteFullArgumentsToComment) {
                    const comment = limitAuditComment(buildAuditCommandLine(ffmpegPath, args));
                    args.splice(args.length - 1, 0, '-metadata', `comment=${comment}`);
                }
                Logger.ILog(`Size retry ${i}: Q${candidate.crf}, measured VMAF ${candidate.score.toFixed(2)}.`);
                Variables['FFmpegExecutor.LastCommandLine'] = buildAuditCommandLine(ffmpegPath, args);
                Variables['FFmpegExecutor.LastArgumentsLine'] = args.map((x) => helpers.quoteProcessArg(x)).join(' ');
                Logger.ILog('FFmpeg.Arguments:\n' + Variables['FFmpegExecutor.LastArgumentsLine']);
                try {
                    Flow.PartPercentageUpdate(0);
                } catch (err) {}
                if (executeArgs) {
                    executeArgs.argumentList = args;
                    result = Flow.Execute(executeArgs);
                } else result = Flow.Execute({ command: ffmpegPath, argumentList: args, timeout: timeout });
                if (!result || result.exitCode !== 0) {
                    Logger.ELog(`Size retry failed: ${getResultText(result).substring(0, 2000)}`);
                    return -1;
                }
            }
            const output = new System.IO.FileInfo(outFile);
            if (!output.Exists || !(output.Length > 0) || helpers.fileStamp(sizePlan.source) !== sizePlan.sourceStamp) {
                Logger.ELog('Output or original source validation failed.');
                return -1;
            }
            const bytes = Number(output.Length);
            attempts.push({ quality: candidate.crf, score: candidate.score, bytes: bytes, source: sizePlan.source });
            Variables['FFmpegExecutor.SizeAttempts'] = JSON.stringify(attempts);
            Logger.ILog(`Encoded size: ${bytes} bytes; limit: ${sizePlan.maxBytes} bytes.`);
            if (bytes <= sizePlan.maxBytes) {
                Variables.AutoQuality_CRF = candidate.crf;
                Variables.AutoQuality_Reason =
                    sizePlan.sizePriority && candidate.score < sizePlan.requested
                        ? 'size_priority'
                        : 'quality_selected';
                Variables.AutoQuality_Score = candidate.score;
                Variables.AutoQuality_Target = Math.max(
                    sizePlan.minimum,
                    Math.min(sizePlan.selectedTarget, Math.floor(candidate.score))
                );
                Variables['AutoQuality_TargetVMAF'] = Variables.AutoQuality_Target;
                Variables.AutoQuality_ActualSize = bytes;
                if (sizePlan.useTags && typeof Flow.AddTags === 'function') {
                    Flow.AddTags([`CRF ${candidate.crf}`, `VMAF ${Math.round(candidate.score)}`]);
                }
                if (typeof Flow.AdditionalInfoRecorder === 'function') {
                    Flow.AdditionalInfoRecorder('CRF', candidate.crf, 1000);
                    Flow.AdditionalInfoRecorder('VMAF', candidate.score.toFixed(1), 1000);
                }
                break;
            }
            System.IO.File.Delete(outFile);
            if (i === sizePlan.candidates.length - 1) {
                Variables.AutoQuality_Reason = 'quality_size_conflict';
                Logger.ELog(`Size validation failed: no measured encode fits the ${sizePlan.maxBytes}-byte limit.`);
                Flow.ResetWorkingFile();
                tryClearModel(KeepModel);
                return -1;
            }
        }
    }
    progress.complete();

    // Update working file and optionally clear model.
    Flow.SetWorkingFile(outFile);
    tryClearModel(KeepModel);
    return 1;
}
