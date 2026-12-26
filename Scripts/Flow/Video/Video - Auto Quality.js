import { ScriptHelpers } from 'Shared/ScriptHelpers';
import { FfmpegHelpers } from 'Shared/FfmpegHelpers';

/**
 * @description Automatically determines optimal CRF/quality based on VMAF or SSIM scoring to minimize file size while maintaining visual quality. Uses Netflix's VMAF metric when available, falls back to SSIM.
 * @help Place this node between 'FFmpeg Builder: Start' and 'FFmpeg Builder: Executor'.
 * @author Vincent Courcelle
 * @revision 36
 * @minimumVersion 24.0.0.0
 * @param {int} TargetVMAF Target VMAF score (0 = auto, 93-99 manual). Quality=97, Balanced=95, Compression=93. Default: 95. Override variable key(s): `TargetVMAF`, `AutoQualityPreset`.
 * @param {int} MinCRF Minimum CRF to search (lower = higher quality, larger file). Suggested: 16-20. Default: 18. Override variable key(s): `MinCRF`, `AutoQualityPreset`.
 * @param {int} MaxCRF Maximum CRF to search (higher = lower quality, smaller file). Suggested: 24-30. Default: 26. Override variable key(s): `MaxCRF`, `AutoQualityPreset`.
 * @param {int} SampleDurationSec Duration of each sample in seconds. Default: 8
 * @param {int} SampleCount Number of samples to take from video. Default: 3
 * @param {int} MaxSearchIterations Maximum binary search iterations. Default: 6
 * @param {bool} PreferSmaller When two CRFs meet target, prefer the smaller file (higher CRF). Default: true
 * @param {bool} UseTags Add FileFlows tags with CRF and quality info (premium feature). Default: false
 * @param {('ultrafast'|'superfast'|'veryfast'|'faster'|'fast'|'medium'|'slow'|'slower'|'veryslow')} Preset Encoder preset for quality testing and final encode. Slower = better compression. Default: veryslow. Override variable key: `Preset`.
 * @param {int} MinSizeReduction Minimum percentage of file size reduction required to proceed (0-100). Default: 0. Override variable key: `MinSizeReduction`.
 * @param {int} MaxParallel Maximum parallel FFmpeg processes (1 = sequential). Default: auto (half CPU cores). Override variable key: `MaxParallel`.
 * @param {bool} EnforceMaxSize Enforce max file size calculated by MiB per hour script. Default: false. Auto-enabled when variable key `MaxFileSize` is set (> 0).
 * @param {('min'|'max'|'average')} ScoreAggregation Method to aggregate sample scores. 'average' recommended for most content. Default: average. Override variable key: `ScoreAggregation`.
 * @param {int} MinimumVMAF Lowest permitted automatic VMAF target (90-99; 0 keeps the requested target). Default: 0. Override variable: `AutoQuality.MinimumVMAF`.
 * @param {bool} SizePriority Meet the size limit even when VMAF must fall below MinimumVMAF. Default: false. Override variable: `AutoQuality.SizePriority`.
 * @param {int} MaximumDenoise Raise existing QSV denoise to this level before lowering the quality floor (0-100; 0 disables). Used only with SizePriority. Default: 0. Override variable: `AutoQuality.MaximumDenoise`.
 * @param {int} MaximumDenoisePasses Maximum QSV denoise passes during size fallback (1-2). Each pass uses GPU frames before one encode. Default: 1. Override variable: `AutoQuality.MaximumDenoisePasses`.
 * @output CRF found and applied to encoder
 * @output Video already optimal (copy mode)
 */
function Script(
    TargetVMAF,
    MinCRF,
    MaxCRF,
    SampleDurationSec,
    SampleCount,
    MaxSearchIterations,
    PreferSmaller,
    UseTags,
    Preset,
    MinSizeReduction,
    MaxParallel,
    EnforceMaxSize,
    ScoreAggregation,
    MinimumVMAF,
    SizePriority,
    MaximumDenoise,
    MaximumDenoisePasses
) {
    Variables.AutoQuality_Validated = false;
    Variables.AutoQuality_AdaptivePlan = '';
    const helpers = new ScriptHelpers();
    const ffmpegHelpers = new FfmpegHelpers();
    const toEnumerableArray = (v, m) => helpers.toEnumerableArray(v, m);
    const safeString = (v) => helpers.safeString(v);
    const detectTargetBitDepth = (v) => helpers.detectTargetBitDepth(v);
    const asJoinedString = (v) => helpers.asJoinedString(v);

    // Local alias for safeString to match previous code style if preferred, or just use safeString directly.
    const safeTokenString = safeString;

    // Use FfmpegHelpers for codec detection and filter manipulation
    const getTargetCodec = (videoStream) => ffmpegHelpers.getTargetCodec(videoStream);
    const getCRFArgument = (codec) => ffmpegHelpers.getCRFArgument(codec);
    const splitFilterChain = (chain) => ffmpegHelpers.splitFilterChain(chain);

    function escapeFfmpegFilterArgValue(value) {
        // ffmpeg filter args use ':' as a separator, so escape it for Windows drive letters.
        // Use forward slashes to avoid backslash escaping rules.
        return String(value === undefined || value === null ? '' : value)
            .replace(/\\/g, '/')
            .replace(/:/g, '\\:');
    }

    // ===== DEFAULTS =====
    if (!MinCRF || MinCRF <= 0) MinCRF = 18;
    if (!MaxCRF || MaxCRF <= 0) MaxCRF = 26;
    if (!SampleDurationSec || SampleDurationSec <= 0) SampleDurationSec = 8;
    if (!SampleCount || SampleCount <= 0) SampleCount = 3;
    if (!MaxSearchIterations || MaxSearchIterations <= 0) MaxSearchIterations = 6;
    if (PreferSmaller === undefined || PreferSmaller === null) PreferSmaller = true;
    if (TargetVMAF === undefined || TargetVMAF === null) TargetVMAF = 95;
    if (!Preset) Preset = 'veryslow';
    if (MinSizeReduction === undefined || MinSizeReduction === null) MinSizeReduction = 0;

    // Allow variable overrides
    if (Variables.TargetVMAF) TargetVMAF = parseInt(Variables.TargetVMAF);
    if (Variables.MinCRF) MinCRF = parseInt(Variables.MinCRF);
    if (Variables.MaxCRF) MaxCRF = parseInt(Variables.MaxCRF);
    if (Variables.Preset) Preset = String(Variables.Preset);
    if (Variables.MinSizeReduction) MinSizeReduction = parseInt(Variables.MinSizeReduction);
    if (Variables.MaxParallel) MaxParallel = parseInt(Variables.MaxParallel);
    if (Variables.ScoreAggregation) ScoreAggregation = String(Variables.ScoreAggregation);

    if (!ScoreAggregation) ScoreAggregation = 'average';
    ScoreAggregation = ScoreAggregation.toLowerCase();
    if (['min', 'max', 'average'].indexOf(ScoreAggregation) === -1) {
        ScoreAggregation = 'average';
    }

    if (!MaxParallel || MaxParallel <= 0) {
        try {
            MaxParallel = Math.max(1, Math.floor(System.Environment.ProcessorCount / 2));
            Logger.ILog(`Auto-detected parallel limit: ${MaxParallel} (Cores: ${System.Environment.ProcessorCount})`);
        } catch (e) {
            MaxParallel = 2;
        }
    }

    if (EnforceMaxSize === undefined || EnforceMaxSize === null) EnforceMaxSize = false;

    const varMaxFileSize = parseInt(Variables.MaxFileSize || 0);
    if (varMaxFileSize > 0) {
        if (!EnforceMaxSize) {
            Logger.ILog(
                `Auto-enabling MaxFileSize enforcement due to Variables.MaxFileSize = ${helpers.bytesToGb(varMaxFileSize).toFixed(2)} GiB`
            );
            EnforceMaxSize = true;
        }
    }

    if (Variables.AutoQualityPreset) {
        const preset = Variables.AutoQualityPreset.toLowerCase();
        if (preset === 'quality') {
            TargetVMAF = 97;
            MinCRF = 16;
            MaxCRF = 24;
        } else if (preset === 'balanced') {
            TargetVMAF = 95;
            MinCRF = 18;
            MaxCRF = 26;
        } else if (preset === 'compression') {
            TargetVMAF = 93;
            MinCRF = 20;
            MaxCRF = 30;
        }
    }

    const sizeSafetyPercent = helpers.clampNumber(
        parseFloat(
            Variables['AutoQuality.SizeSafetyPercent'] === undefined ? 25 : Variables['AutoQuality.SizeSafetyPercent']
        ),
        0,
        30
    );
    let sizeBudget =
        EnforceMaxSize && varMaxFileSize > 0
            ? varMaxFileSize * (1 - (isNaN(sizeSafetyPercent) ? 25 : sizeSafetyPercent) / 100)
            : 0;

    const minimumVmafRaw =
        Variables['AutoQuality.MinimumVMAF'] === undefined
            ? Number(MinimumVMAF || 0)
            : Number(Variables['AutoQuality.MinimumVMAF']);
    if (!isFinite(minimumVmafRaw) || (minimumVmafRaw !== 0 && (minimumVmafRaw < 90 || minimumVmafRaw > 99))) {
        Logger.ELog('MinimumVMAF must be zero or a value from 90 to 99.');
        return -1;
    }
    const sizePriority = helpers.truthy(
        Variables['AutoQuality.SizePriority'] === undefined ? SizePriority : Variables['AutoQuality.SizePriority']
    );
    const maximumDenoise = Number(
        Variables['AutoQuality.MaximumDenoise'] === undefined
            ? MaximumDenoise || 0
            : Variables['AutoQuality.MaximumDenoise']
    );
    const maximumDenoisePasses = Number(
        Variables['AutoQuality.MaximumDenoisePasses'] === undefined
            ? MaximumDenoisePasses || 1
            : Variables['AutoQuality.MaximumDenoisePasses']
    );
    if (maximumDenoisePasses !== 1 && maximumDenoisePasses !== 2) {
        Logger.ELog('MaximumDenoisePasses must be 1 or 2.');
        return -1;
    }
    if (!isFinite(maximumDenoise) || maximumDenoise < 0 || maximumDenoise > 100) {
        Logger.ELog('MaximumDenoise must be from 0 to 100.');
        return -1;
    }
    if (sizePriority && !(sizeBudget > 0)) {
        Logger.ELog('SizePriority requires a positive MaxFileSize.');
        return -1;
    }
    const adaptiveSize = (minimumVmafRaw > 0 || sizePriority) && sizeBudget > 0;
    if (adaptiveSize && (!(MinCRF >= 1) || !(MaxCRF <= 51) || MaxCRF < MinCRF)) {
        Logger.ELog('Adaptive quality range must be from 1 to 51.');
        return -1;
    }
    if (adaptiveSize && Variables['AutoQuality.SizeSafetyPercent'] === undefined) sizeBudget = varMaxFileSize;
    Variables.AutoQuality_SizeBudget = sizeBudget;
    if (adaptiveSize && (!isFinite(MinSizeReduction) || MinSizeReduction < 0 || MinSizeReduction > 100)) {
        Logger.ELog('MinSizeReduction must be from 0 to 100.');
        return -1;
    }
    if (adaptiveSize && MinSizeReduction === 100) {
        Variables.AutoQuality_Reason = 'quality_size_conflict';
        Logger.ELog('A nonempty output cannot meet 100% size reduction.');
        return -1;
    }

    // ===== VALIDATE FFMPEG BUILDER =====
    const ffmpegModel = Variables.FfmpegBuilderModel;
    if (!ffmpegModel) {
        Logger.ELog(
            'Auto quality: FFmpeg Builder model not found. Place this node between FFmpeg Builder Start and Executor.'
        );
        return -1;
    }

    const video = ffmpegModel.VideoStreams && ffmpegModel.VideoStreams[0];
    if (!video) {
        Logger.ELog('Auto quality: No video stream found in FFmpeg Builder model.');
        return -1;
    }

    // ===== FORCE CRF =====
    if (Variables.ForceCRF && adaptiveSize) {
        Logger.ELog('ForceCRF cannot bypass adaptive VMAF and size checks.');
        return -1;
    }
    if (Variables.ForceCRF) {
        const forceCrf = parseInt(Variables.ForceCRF);
        if (!isNaN(forceCrf)) {
            Logger.ILog(`ForceCRF variable set to ${forceCrf}. Bypassing quality search.`);
            const targetCodec = getTargetCodec(video);
            applyCRF(video, forceCrf, targetCodec, Preset);

            Variables.AutoQuality_CRF = forceCrf;
            Variables.AutoQuality_Reason = 'forced_by_variable';

            if (UseTags && typeof Flow.AddTags === 'function') {
                Flow.AddTags([`CRF ${forceCrf}`, `Forced`]);
            }
            return 1;
        }
    }

    // ===== GET TOOL PATHS =====
    // Use ffmpeg_vmaf variable if set (for VMAF-enabled FFmpeg), otherwise use default
    const customFfmpeg = Variables['ffmpeg_vmaf'];
    const ffmpegToolPath = Flow.GetToolPath('ffmpeg');
    const ffmpegPath = customFfmpeg || ffmpegToolPath;
    // Use the main configured FFmpeg for sample encodes so hw filters/encoders are available.
    const ffmpegEncodePath = ffmpegToolPath || ffmpegPath;
    if (!ffmpegPath) {
        Logger.ELog(
            'Auto quality: ffmpeg not found. Ensure ffmpeg is configured in FileFlows or set the ffmpeg_vmaf variable.'
        );
        return -1;
    }
    if (customFfmpeg) {
        Logger.ILog('Using custom FFmpeg (ffmpeg_vmaf): ' + ffmpegPath);
    } else {
        Logger.ILog('Using default FFmpeg: ' + ffmpegPath);
    }

    // ===== CHECK FOR LIBVMAF SUPPORT =====
    // Test if FFmpeg has libvmaf compiled in, fall back to SSIM if not
    let qualityMetric = 'SSIM'; // Default to SSIM (always available)
    try {
        Logger.DLog(`Checking for libvmaf support in: ${ffmpegPath}`);

        // Use a targeted check to avoid printing the full `-filters` output to logs.
        let vmafCheck = null;
        try {
            vmafCheck = helpers.executeSilently(
                ffmpegPath,
                ['-hide_banner', '-loglevel', 'error', '-h', 'filter=libvmaf'],
                30
            );
        } catch (e) {
            // This catch block might not be reached if executeSilently swallows exceptions,
            // so we handle exitCode -1 below.
        }

        // Fallback if executeSilently failed (e.g. .NET types not available)
        if (!vmafCheck || vmafCheck.exitCode === -1) {
            Logger.DLog('executeSilently failed or returned -1, falling back to Flow.Execute');
            vmafCheck = Flow.Execute({
                command: ffmpegPath,
                argumentList: ['-hide_banner', '-loglevel', 'error', '-h', 'filter=libvmaf'],
                timeout: 30,
                silent: true
            });
        }

        const vmafOut = (vmafCheck.output || '') + (vmafCheck.standardOutput || '') + (vmafCheck.standardError || '');
        if (vmafCheck.exitCode === 0 && /libvmaf/i.test(vmafOut)) {
            qualityMetric = 'VMAF';
        } else {
            const msg = `libvmaf not available. ExitCode: ${vmafCheck.exitCode}. Output: ${vmafOut.trim()}`;
            if (customFfmpeg) {
                // User explicitly requested this binary, so warn them loudly if it fails
                Logger.WLog(msg);
            } else {
                Logger.DLog(msg);
            }
        }
    } catch (e) {
        Logger.WLog(`Could not check for libvmaf support: ${e}`);
    }

    if (qualityMetric === 'VMAF') {
        Logger.DLog('Quality metric: VMAF (libvmaf available)');
    } else {
        Logger.WLog('Quality metric: SSIM (libvmaf not available, using fallback)');
        Logger.DLog('For better quality detection, install FFmpeg with --enable-libvmaf');
    }
    Variables.AutoQuality_Metric = qualityMetric;

    // ===== GATHER VIDEO INFO =====
    const metadata = helpers.getVideoMetadata();
    const duration = metadata.duration;
    const width = metadata.width || 1920;
    const height = metadata.height || 1080;

    const viVar = Variables.vi;
    const videoInfo = (viVar && viVar.VideoInfo) || ffmpegModel.VideoInfo;
    if (!videoInfo) {
        Logger.ELog('Auto quality: VideoInfo not available. Ensure Video File node ran before this.');
        return -1;
    }

    const fileVar = Variables.file;

    const sourceFile = (fileVar && fileVar.FullName) || Flow.WorkingFile;
    const explicitOriginal = helpers.originalSourcePath(Variables['file.Orig.FullName'], fileVar);
    const originalFile = explicitOriginal || sourceFile;

    let originalStamp = '';
    if (adaptiveSize) {
        try {
            if (!explicitOriginal) throw new Error('Adaptive size encoding requires the original source path.');
            originalStamp = helpers.fileStamp(originalFile);
            sizeBudget = Math.floor(
                Math.min(sizeBudget, JSON.parse(originalStamp).bytes * (1 - MinSizeReduction / 100))
            );
            Variables.AutoQuality_SizeBudget = sizeBudget;
        } catch (e) {
            Variables.AutoQuality_Reason = 'original_source_unavailable';
            const agent = Variables['AgentName'] || 'current agent';
            Logger.ELog(`Original source check failed: ${e} (agent: ${agent}).`);
            return -1;
        }
    }

    const videoStreams = helpers.toEnumerableArray(videoInfo.VideoStreams, 10);
    const videoStream0 = videoStreams.length > 0 ? videoStreams[0] : null;

    const videoCodec = videoStream0 && videoStream0.Codec ? String(videoStream0.Codec).toLowerCase() : '';
    const videoBitrate = getVideoBitrate(videoInfo);
    const fps = (videoStream0 && videoStream0.FramesPerSecond) || 24;
    const is10Bit = (videoStream0 && videoStream0.Is10Bit) || (videoStream0 && videoStream0.Bits === 10);
    const targetBitDepth = detectTargetBitDepth(video);
    const sourceBitDepth = (videoStream0 && videoStream0.Bits) || (is10Bit ? 10 : targetBitDepth);
    const use10BitForTests = is10Bit || targetBitDepth >= 10;
    const isHDR = (videoStream0 && videoStream0.HDR) || false;
    const isDolbyVision = (videoStream0 && videoStream0.DolbyVision) || false;

    Logger.ILog(
        `Source: ${width}x${height}, ${fps}fps, ${Math.round(videoBitrate / 1000)}kbps, codec=${videoCodec}, HDR=${isHDR}, 10bit=${use10BitForTests}, duration=${Math.round(duration)}s`
    );

    // Validate duration - must be a positive number
    if (!duration || isNaN(duration) || duration <= 0) {
        Logger.ELog(`Auto quality: Could not determine video duration.`);
        Logger.WLog('Leaving quality settings unchanged.');
        Variables.AutoQuality_CRF = 'unchanged';
        Variables.AutoQuality_Reason = 'unknown_duration';
        return adaptiveSize ? -1 : 1;
    }

    if (duration < 30) {
        Logger.WLog('Auto quality: Video too short for reliable VMAF sampling. Leaving quality settings unchanged.');
        Variables.AutoQuality_CRF = 'unchanged';
        Variables.AutoQuality_Reason = 'short_video';
        return adaptiveSize ? -1 : 1;
    }

    // ===== DETECT ENCODER =====
    const targetCodec = getTargetCodec(video);
    const crfArg = getCRFArgument(targetCodec);
    Logger.DLog(`Target encoder: ${targetCodec}, CRF argument: ${crfArg}`);

    // ===== UPSTREAM VIDEO FILTERS (from FFmpeg Builder) =====
    const encodingParamFilter = getVideoFilterFromEncodingParameters(video);
    const cropFilter = getCropFilterFromModel(video);
    let upstreamVideoFilters = encodingParamFilter || getUpstreamVideoFilters(video);

    // Debug: log what we found from EncodingParameters
    Logger.DLog(`Auto quality: encodingParamFilter from EncodingParameters: '${encodingParamFilter || '(empty)'}'`);

    // Fallback: if no filters found in EncodingParameters or model, try Variables.filters (set by Cleaning Filters)
    if (!upstreamVideoFilters) {
        const cleaningFiltersVar = String(Variables.filters || Variables['video_filters'] || '').trim();
        if (cleaningFiltersVar) {
            upstreamVideoFilters = cleaningFiltersVar;
            Variables.AutoQuality_FilterSource = 'variables-filters';
            Logger.ILog(`Auto quality: using filters from Variables.filters: ${upstreamVideoFilters}`);
        }
    }

    if (encodingParamFilter) {
        Variables.AutoQuality_FilterSource = 'encoding-params';
        if (cropFilter && upstreamVideoFilters.indexOf('crop=') < 0) {
            upstreamVideoFilters = cropFilter + ',' + upstreamVideoFilters;
        }
    } else if (!upstreamVideoFilters) {
        Variables.AutoQuality_FilterSource = 'model';
    }

    Variables.AutoQuality_UpstreamVideoFilters = upstreamVideoFilters;
    Variables.AutoQuality_EncodingParamFilter = encodingParamFilter || '';
    if (upstreamVideoFilters) {
        Logger.DLog(
            `Auto quality: using upstream video filters for sampling: ${upstreamVideoFilters} (source=${Variables.AutoQuality_FilterSource})`
        );
    } else {
        // Sanity check: warn if filters exist on the model but none are present in EncodingParameters.
        // Some runner versions may ignore Filter/Filters collections in "New mode", so prefer using Cleaning Filters (or equivalent) to inject '-filter:v:0'.
        const maybeModelFilters =
            asJoinedString(video.Filter) || asJoinedString(video.Filters) || asJoinedString(video.OptionalFilter) || '';
        if (maybeModelFilters) {
            Logger.WLog(
                'Auto quality: video filters exist on the FFmpeg Builder model, but no filter chain was found in EncodingParameters; the final executor may ignore them depending on runner version.'
            );
        }
        Logger.WLog('Auto quality: no upstream filters detected - reference and test encodes will use raw source');
    }

    // "Extra high quality" reference transcode quality used as the VMAF/SSIM reference.
    // For hardware encoders this is a "quality value" (eg QSV global_quality), not CRF.
    const referenceQuality = getReferenceQuality(MinCRF, targetCodec);
    Variables.AutoQuality_ReferenceCRF = referenceQuality;

    // ===== CONTENT-AWARE TARGET QUALITY =====
    let effectiveTargetVMAF = TargetVMAF;
    if (TargetVMAF === 0) {
        effectiveTargetVMAF = calculateAutoTargetVMAF();
    }

    if (adaptiveSize && qualityMetric !== 'VMAF') {
        Logger.ELog('Adaptive VMAF limits require libvmaf.');
        return -1;
    }

    if (adaptiveSize && effectiveTargetVMAF < minimumVmafRaw) {
        Logger.ELog('MinimumVMAF must not exceed the requested target.');
        return -1;
    }

    // Convert VMAF target to SSIM if using SSIM metric
    // Approximate mapping: VMAF 93→SSIM 0.970, VMAF 95→SSIM 0.980, VMAF 97→SSIM 0.990
    let effectiveTarget = effectiveTargetVMAF;
    if (qualityMetric === 'SSIM') {
        // Linear interpolation: VMAF 90-100 → SSIM 0.96-1.0
        effectiveTarget = 0.96 + (effectiveTargetVMAF - 90) * 0.004;
        effectiveTarget = Math.max(0.95, Math.min(0.999, effectiveTarget));
        Logger.ILog(`Target: VMAF ${effectiveTargetVMAF} → SSIM ${effectiveTarget.toFixed(3)}`);
    } else {
        Logger.ILog(`Target VMAF: ${effectiveTargetVMAF}`);
    }

    // ===== CHECK IF ENCODING IS NEEDED =====
    const targetCodecBase = targetCodec
        .replace(/_qsv|_nvenc|_vaapi|_amf|lib/g, '')
        .replace('x264', 'h264')
        .replace('x265', 'hevc');
    const sourceCodecNormalized = videoCodec.replace('h.264', 'h264');

    if (sourceCodecNormalized === targetCodecBase || sourceCodecNormalized.includes(targetCodecBase)) {
        // Same codec - check if bitrate is acceptable
        const maxAcceptableBitrate = getMaxAcceptableBitrate(width, height);
        if (videoBitrate <= maxAcceptableBitrate && !ffmpegModel.ForceEncode && !adaptiveSize) {
            Logger.ILog(`Video already in ${videoCodec} at acceptable bitrate. Skipping encode.`);
            Variables.AutoQuality_CRF = 'copy';
            Variables.AutoQuality_Reason = 'already_optimal';
            if (UseTags && typeof Flow.AddTags === 'function') {
                Flow.AddTags(['Copy']);
            }
            return 2;
        }
    }

    // ===== CALCULATE SAMPLE POSITIONS =====
    const samplePositions = calculateSamplePositions(duration, SampleCount, SampleDurationSec);
    Logger.DLog(`Sample positions: ${samplePositions.map((p) => Math.round(p) + 's').join(', ')}`);

    // Extract short video-only sample files once (provider-style) to avoid repeatedly opening/seeking the full source.
    // If extraction fails, fall back to seeking into the full source for each encode/metric run.
    const samples = extractVideoSamples(ffmpegEncodePath, originalFile, samplePositions, SampleDurationSec);
    const extractedCount = samples.filter((s) => s.isTempSample).length;
    if (extractedCount > 0) {
        Logger.DLog(`Extracted ${extractedCount}/${samplePositions.length} sample files for quality testing`);
    } else {
        Logger.WLog('Could not extract sample files; falling back to direct seeking into the source for tests');
    }

    // ===== DARK SCENE DETECTION =====
    // Analyze luminance of samples to detect dark content
    const useDarkSceneBoost = TargetVMAF === 0 || Variables['AutoQuality.DarkSceneBoost'] === true;
    const avgLuminance = useDarkSceneBoost
        ? analyzeLuminance(ffmpegPath, originalFile, samplePositions, SampleDurationSec)
        : -1;
    let luminanceBoost = 0;

    if (avgLuminance >= 0) {
        // Luminance scale: 0 (black) to 255 (white)
        // Typical values: very dark <40, dark 40-70, normal 70-150, bright >150
        if (avgLuminance < 40) {
            luminanceBoost = 3; // Very dark content - significant quality boost
            Logger.ILog(
                `Dark scene detection: VERY DARK (avg luma ${avgLuminance.toFixed(1)}) - boosting quality by ${luminanceBoost}`
            );
        } else if (avgLuminance < 60) {
            luminanceBoost = 2; // Dark content - moderate quality boost
            Logger.ILog(
                `Dark scene detection: DARK (avg luma ${avgLuminance.toFixed(1)}) - boosting quality by ${luminanceBoost}`
            );
        } else if (avgLuminance < 80) {
            luminanceBoost = 1; // Somewhat dark - small quality boost
            Logger.ILog(
                `Dark scene detection: SOMEWHAT DARK (avg luma ${avgLuminance.toFixed(1)}) - boosting quality by ${luminanceBoost}`
            );
        } else {
            Logger.DLog(`Dark scene detection: NORMAL/BRIGHT (avg luma ${avgLuminance.toFixed(1)}) - no adjustment`);
        }
    } else if (useDarkSceneBoost) {
        Logger.WLog('Dark scene detection: Could not analyze luminance, skipping adjustment');
    }

    // Apply luminance boost to target
    if (luminanceBoost > 0) {
        if (qualityMetric === 'VMAF') {
            effectiveTarget = Math.min(effectiveTarget + luminanceBoost, 99);
            effectiveTargetVMAF = Math.min(effectiveTargetVMAF + luminanceBoost, 99);
        } else {
            // SSIM: boost by ~0.005 per level
            effectiveTarget = Math.min(effectiveTarget + luminanceBoost * 0.005, 0.999);
        }
        Logger.ILog(
            `Adjusted target: ${qualityMetric} ${qualityMetric === 'SSIM' ? effectiveTarget.toFixed(3) : effectiveTarget}`
        );
    }

    Variables.AutoQuality_AvgLuminance = avgLuminance;
    Variables.AutoQuality_LuminanceBoost = luminanceBoost;

    // ===== QUALITY-BASED CRF SEARCH =====
    const targetDisplay = qualityMetric === 'SSIM' ? effectiveTarget.toFixed(3) : effectiveTarget;
    Logger.DLog(
        `Starting ${qualityMetric}-based CRF search: CRF ${MinCRF}-${MaxCRF}, target ${qualityMetric} ${targetDisplay}`
    );

    const _filtersNeedQsv = detectNeedsQsvFilters(upstreamVideoFilters);

    // Reference strategy:
    // - encoded: pre-encode high quality reference samples using the same encoder + filters as tests.
    //            This ensures apples-to-apples comparison (both go through identical pipeline, only quality differs).
    // - source: compare against the raw sample (no reference transcode). Not recommended as encoder-introduced
    //           changes (colorspace, chroma subsampling) can artificially lower scores.
    // - filtered-in-metric: apply software filters to the reference stream inside the VMAF/SSIM pass (no reference transcode).
    //
    // Default ("auto"): always use 'encoded' to ensure reference and test samples are computed identically.
    let referenceMode = 'auto';
    try {
        const rm = String(Variables.AutoQuality_ReferenceMode || '')
            .trim()
            .toLowerCase();
        if (rm) referenceMode = rm;
    } catch (e) {}
    if (referenceMode === 'auto') {
        // Always use 'encoded' so both reference and test go through the same encoding pipeline.
        // This ensures the quality measurement reflects only the difference in quality settings,
        // not encoder-introduced artifacts like colorspace conversion or chroma subsampling.
        referenceMode = 'encoded';
    }
    if (adaptiveSize) referenceMode = 'encoded';
    Variables['AutoQuality_ReferenceModeUsed'] = referenceMode;
    if (referenceMode !== 'encoded' && referenceMode !== 'source' && referenceMode !== 'filtered-in-metric') {
        referenceMode = 'encoded';
    }

    let referenceSamples =
        referenceMode === 'encoded'
            ? encodeReferenceSamplesForAutoQuality(
                  ffmpegEncodePath,
                  samples,
                  SampleDurationSec,
                  use10BitForTests,
                  video,
                  targetCodec,
                  upstreamVideoFilters,
                  referenceQuality
              )
            : [];

    if (referenceMode === 'encoded' && referenceSamples.length !== samples.length) {
        Logger.ELog('Not all reference samples could be encoded.');
        Variables.AutoQuality_CRF = 'unchanged';
        Variables.AutoQuality_Reason = 'reference_encode_failed';
        cleanupFiles(referenceSamples.map((r) => r.path));
        cleanupFiles(samples.filter((r) => r.isTempSample).map((r) => r.inputFile));
        return -1;
    }

    const searchResults = [];
    let bestCRF = null;
    let bestScore = 0;
    let measurementFailed = false;

    const requestedTarget = effectiveTarget;
    const targets = adaptiveSize ? ffmpegHelpers.qualityTargets(requestedTarget, minimumVmafRaw) : [requestedTarget];
    const strongerFilters =
        sizePriority && maximumDenoise > 0
            ? ffmpegHelpers.raiseQsvDenoise(upstreamVideoFilters, maximumDenoise, maximumDenoisePasses)
            : upstreamVideoFilters;
    const raiseDenoise = strongerFilters !== upstreamVideoFilters;
    if (raiseDenoise) targets.splice(1, 0, requestedTarget);
    if (sizePriority) targets.push(0);
    const referenceBatches = referenceMode === 'encoded' ? 1 : 0;
    const estimatedTotalBatches = referenceBatches + (MaxSearchIterations * targets.length + MaxCRF - MinCRF) * 2;
    let batchesCompleted = referenceBatches;
    let iterations = 0;
    let selected = null;

    function measureCandidate(testCRF) {
        const cached = searchResults.find((r) => r.crf === testCRF);
        if (cached) return cached;
        iterations++;
        Logger.DLog(`Testing CRF ${testCRF} at target ${effectiveTarget}...`);
        if (typeof Flow.AdditionalInfoRecorder === 'function') {
            Flow.AdditionalInfoRecorder(
                'Auto Quality',
                sizePriority && effectiveTarget === 0
                    ? `Q${testCRF}, size limit`
                    : `Q${testCRF}, VMAF ${effectiveTarget}`,
                1
            );
        }
        const result = measureQualityAtQualityValue(
            ffmpegEncodePath,
            ffmpegPath,
            samples,
            testCRF,
            video,
            targetCodec,
            SampleDurationSec,
            use10BitForTests,
            qualityMetric,
            upstreamVideoFilters,
            referenceMode,
            referenceSamples,
            batchesCompleted,
            estimatedTotalBatches
        );
        batchesCompleted += 2;
        if (!result || result.score < 0) {
            Logger.ELog(`${qualityMetric} measurement failed for CRF ${testCRF}. Stopping quality search.`);
            measurementFailed = true;
            return null;
        }
        const row = {
            crf: testCRF,
            score: result.score,
            min: result.min,
            max: result.max,
            avg: result.avg,
            size: result.bitrate * duration + getEstimatedAudioSize(ffmpegModel, duration)
        };
        searchResults.push(row);
        Logger.DLog(
            `CRF ${testCRF}: ${qualityMetric} ${row.score.toFixed(2)}, Est. Size: ${helpers.bytesToGb(row.size).toFixed(2)} GiB`
        );
        return row;
    }

    try {
        for (let t = 0; t < targets.length && !measurementFailed; t++) {
            if (raiseDenoise && t === 1) {
                Logger.ILog(
                    `Size fallback: raising QSV denoise to ${maximumDenoise}, ${maximumDenoisePasses} pass(es), before reducing quality.`
                );
                cleanupFiles(referenceSamples.map((r) => r.path));
                ffmpegHelpers.raiseModelQsvDenoise(
                    video,
                    maximumDenoise,
                    maximumDenoisePasses,
                    toEnumerableArray,
                    safeString
                );
                upstreamVideoFilters = strongerFilters;
                referenceSamples = encodeReferenceSamplesForAutoQuality(
                    ffmpegEncodePath,
                    samples,
                    SampleDurationSec,
                    use10BitForTests,
                    video,
                    targetCodec,
                    upstreamVideoFilters,
                    referenceQuality
                );
                searchResults.length = 0;
                if (referenceSamples.length !== samples.length) {
                    Logger.ELog('Stronger denoise reference encoding failed.');
                    measurementFailed = true;
                    break;
                }
                Variables.AutoQuality_DenoiseLevel = maximumDenoise;
                Variables.AutoQuality_DenoisePasses = maximumDenoisePasses;
                Variables.denoiseLevel = maximumDenoise;
                Variables.qsv_denoise_value = maximumDenoise;
                Variables.applied_vpp_qsv_filter = upstreamVideoFilters;
                Variables['applied_denoise_qsv'] = upstreamVideoFilters;
                Variables.applied_denoise = upstreamVideoFilters;
                Variables.filters = upstreamVideoFilters;
            }
            effectiveTarget = targets[t];
            const prioritizeQuality = sizePriority && effectiveTarget === 0;
            let lowCRF = MinCRF;
            let highCRF = MaxCRF;
            if (t > 0)
                Logger.ILog(
                    prioritizeQuality
                        ? 'Size fallback: prioritizing the size limit; VMAF remains measured.'
                        : `Size fallback: testing VMAF target ${effectiveTarget}.`
                );
            for (let i = 0; lowCRF <= highCRF && i < MaxSearchIterations; i++) {
                const testCRF = Math.round((lowCRF + highCRF) / 2);
                const row = measureCandidate(testCRF);
                if (!row) break;
                if (row.score < effectiveTarget) highCRF = testCRF - 1;
                else if (sizeBudget > 0 && row.size > sizeBudget) lowCRF = testCRF + 1;
                else if (prioritizeQuality) highCRF = testCRF - 1;
                else if (PreferSmaller) lowCRF = testCRF + 1;
                else break;
            }
            selected = measurementFailed
                ? null
                : ffmpegHelpers.selectQualityResult(
                      searchResults,
                      effectiveTarget,
                      sizeBudget,
                      prioritizeQuality ? false : PreferSmaller
                  );
            if (selected) break;
        }
        // Prepare measured options for full-file size corrections. All encode from the raw samples.
        if (adaptiveSize && selected && !measurementFailed) {
            if (sizePriority) {
                const retries = ffmpegHelpers.qualityRetryValues(selected.crf, MaxCRF);
                for (let i = 0; i < retries.length; i++) {
                    if (!measureCandidate(retries[i])) break;
                }
            } else {
                for (let q = selected.crf + 1; q <= MaxCRF; q++) {
                    const row = measureCandidate(q);
                    if (!row || row.score < minimumVmafRaw) break;
                }
            }
        }
    } finally {
        cleanupFiles(referenceSamples.map((r) => r.path));
        cleanupFiles(samples.filter((s) => s.isTempSample).map((s) => s.inputFile));
    }
    if (measurementFailed) selected = null;
    if (!selected) {
        logResultsTable(searchResults, null, effectiveTarget, qualityMetric);
        Variables.AutoQuality_CRF = 'unchanged';
        Variables.AutoQuality_Reason = measurementFailed ? 'quality_measurement_failed' : 'quality_size_conflict';
        Variables.AutoQuality_Results = JSON.stringify(searchResults);
        if (!measurementFailed) {
            Logger.ELog(`No tested quality value meets ${qualityMetric} ${targetDisplay} and the size budget.`);
        }
        return -1;
    }
    bestCRF = selected.crf;
    bestScore = selected.score;
    if (sizePriority && effectiveTarget === 0) effectiveTarget = Math.min(requestedTarget, Math.floor(bestScore));

    logResultsTable(searchResults, bestCRF, effectiveTarget, qualityMetric);

    // ===== CHECK SIZE REDUCTION =====
    if (bestCRF !== null) {
        const bestResult = searchResults.find((r) => r.crf === bestCRF);
        const estimatedSize = bestResult ? bestResult.size : 0;
        let currentSize = 0;
        try {
            if (fileVar && fileVar.Size) currentSize = fileVar.Size;
            else {
                const fi = new System.IO.FileInfo(sourceFile);
                if (fi.Exists) currentSize = fi.Length;
            }
        } catch (e) {}

        if (currentSize > 0 && estimatedSize > 0) {
            const reduction = (1 - estimatedSize / currentSize) * 100;
            const reductionDisplay = reduction.toFixed(1);

            if (reduction < MinSizeReduction) {
                Logger.WLog(
                    `Auto quality: Estimated size reduction ${reductionDisplay}% is less than required ${MinSizeReduction}%. Skipping encode.`
                );
                Logger.ILog(
                    `Estimated: ${helpers.bytesToGb(estimatedSize).toFixed(2)} GiB, Current: ${helpers
                        .bytesToGb(currentSize)
                        .toFixed(2)} GiB`
                );

                if (adaptiveSize) {
                    Variables.AutoQuality_Reason = 'quality_size_conflict';
                    Logger.ELog('The measured encode cannot meet the required size reduction.');
                    return -1;
                }
                Variables.AutoQuality_CRF = 'copy';
                Variables.AutoQuality_Reason = 'insufficient_reduction';
                Variables.AutoQuality_Score = bestScore;
                Variables.AutoQuality_Metric = qualityMetric;
                Variables.AutoQuality_Target = effectiveTarget;
                Variables.AutoQuality_EstimatedReduction = reduction;

                if (UseTags && typeof Flow.AddTags === 'function') {
                    Flow.AddTags(['Copy']);
                }
                return 2;
            } else {
                Logger.ILog(`Estimated size reduction: ${reductionDisplay}% (Target >= ${MinSizeReduction}%)`);
            }
        }
    }

    // ===== APPLY CRF AND PRESET TO ENCODER =====
    applyCRF(video, bestCRF, targetCodec, Preset);

    // Store results
    Variables.AutoQuality_CRF = bestCRF;
    Variables.AutoQuality_Reason = sizePriority && bestScore < minimumVmafRaw ? 'size_priority' : 'quality_selected';
    Variables.AutoQuality_Score = bestScore;
    Variables.AutoQuality_Metric = qualityMetric;
    Variables.AutoQuality_Target = effectiveTarget;
    Variables['AutoQuality_TargetVMAF'] = sizePriority ? effectiveTarget : effectiveTargetVMAF; // Keep for backwards compatibility
    Variables.AutoQuality_Validated = true;
    if (adaptiveSize) {
        const sourceBytes = JSON.parse(originalStamp).bytes;
        const maxOutputBytes = Math.floor(Math.min(varMaxFileSize, sourceBytes * (1 - MinSizeReduction / 100)));
        const candidates = searchResults
            .filter((r) => r.crf >= bestCRF && r.score >= (sizePriority ? 0 : minimumVmafRaw) && r.size > 0)
            .sort((a, b) => a.crf - b.crf);
        Variables.AutoQuality_AdaptivePlan = JSON.stringify({
            source: originalFile,
            sourceStamp: originalStamp,
            maxBytes: maxOutputBytes,
            minimum: sizePriority ? 0 : minimumVmafRaw,
            sizePriority: sizePriority,
            requested: requestedTarget,
            useTags: !!UseTags,
            selectedTarget: sizePriority ? requestedTarget : effectiveTarget,
            qualityArg: crfArg,
            signature: ffmpegHelpers.videoSettingsSignature(video, toEnumerableArray, safeString),
            candidates: candidates
        });
        Variables.AutoQuality_RequestedTarget = requestedTarget;
        Variables['AutoQuality_TargetVMAF'] = effectiveTarget;
    }
    Variables.AutoQuality_Iterations = iterations;
    Variables.AutoQuality_Results = JSON.stringify(searchResults);

    const finalScoreDisplay = qualityMetric === 'SSIM' ? bestScore.toFixed(4) : bestScore.toFixed(1);
    if (typeof Flow.AdditionalInfoRecorder === 'function') {
        Flow.AdditionalInfoRecorder('CRF', bestCRF, 1000);
        Flow.AdditionalInfoRecorder(qualityMetric, finalScoreDisplay, 1000);
    }

    if (UseTags && !adaptiveSize) {
        const tagScore = qualityMetric === 'SSIM' ? bestScore.toFixed(3) : Math.round(bestScore);
        if (typeof Flow.AddTags === 'function') {
            Flow.AddTags([`CRF ${bestCRF}`, `${qualityMetric} ${tagScore}`]);
        }
    }

    Logger.ILog(
        `Auto quality complete: CRF ${bestCRF} (${qualityMetric} ${finalScoreDisplay}, target ${effectiveTarget})`
    );
    return 1;

    // ===== HELPER FUNCTIONS =====

    /**
     * Executes multiple FFmpeg commands in parallel using System.Diagnostics.Process
     * Captures output to temporary log files to avoid buffer deadlocks
     * @param {Array} tasks Array of { id, command, args }
     * @param {int} concurrency Max parallel processes
     * @returns {Object} Map of id -> { exitCode, output, duration }
     */
    function executeBatch(tasks, concurrency) {
        if (!tasks || tasks.length === 0) return {};

        const results = {};

        let canUseProcess = false;
        try {
            new System.Diagnostics.ProcessStartInfo();
            canUseProcess = true;
        } catch (e) {
            canUseProcess = false;
        }

        if (!canUseProcess) {
            Logger.DLog(
                'System.Diagnostics.ProcessStartInfo not available; falling back to sequential execution via Flow.Execute'
            );
            for (let i = 0; i < tasks.length; i++) {
                const task = tasks[i];
                const startTime = Date.now();
                try {
                    const r = Flow.Execute({
                        command: task.command,
                        argumentList: task.args,
                        timeout: 3600,
                        silent: true
                    });
                    results[task.id] = {
                        exitCode: r.exitCode,
                        output: (r.standardOutput || '') + '\n' + (r.standardError || '') + '\n' + (r.output || ''),
                        duration: Date.now() - startTime
                    };
                } catch (e) {
                    results[task.id] = { exitCode: -1, output: String(e) };
                }
            }
            return results;
        }

        const queue = tasks.slice();
        const running = [];

        Logger.DLog(`Executing ${tasks.length} tasks with concurrency ${concurrency}...`);

        while (queue.length > 0 || running.length > 0) {
            while (running.length < concurrency && queue.length > 0) {
                const task = queue.shift();
                const logFile = System.IO.Path.Combine(Flow.TempPath, `batch_${Flow.NewGuid()}.log`);

                try {
                    const psi = new System.Diagnostics.ProcessStartInfo();
                    psi.FileName = task.command;
                    // We redirect stdout/stderr to a file using shell redirection if possible,
                    // BUT ProcessStartInfo with UseShellExecute=false (required for direct arg passing) doesn't support ">".
                    // So we must read streams. To avoid deadlocks in Jint without async,
                    // we will let FFmpeg write to a file via command line args if possible,
                    // OR we accept that we might block if we try to read standard output.
                    // BEST APPROACH: Set FFmpeg to write log to file using environment variable or specific arg if possible?
                    // No, generic approach:
                    // Use standard process execution but redirect stdout/err to null in .NET and rely on log file passed as arg?
                    // No, we need the output for VMAF parsing.

                    // Jint workaround: We can't easily use async read.
                    // We will use the approach of NOT redirecting to .NET streams, but letting the process inherit handles?
                    // No, that prints to console.

                    // Actually, we can assume FFmpeg tasks here.
                    // We can append ` > logfile 2>&1` if we run via shell (bash/cmd).

                    const isWindows = Flow.IsWindows;
                    if (isWindows) {
                        psi.FileName = 'cmd.exe';
                        // Quote the command and the arguments carefully
                        // Suppress libva info messages via environment variable
                        const cmdLine = `set LIBVA_MESSAGING_LEVEL=0 && "${task.command}" ${task.args.map((a) => helpers.quoteProcessArg(a)).join(' ')} > "${logFile}" 2>&1`;
                        psi.Arguments = `/C "${cmdLine}"`;
                    } else {
                        psi.FileName = '/bin/bash';
                        // Suppress libva info messages via environment variable
                        const cmdLine = `export LIBVA_MESSAGING_LEVEL=0; "${task.command}" ${task.args.map((a) => helpers.quoteProcessArg(a)).join(' ')} > "${logFile}" 2>&1`;
                        psi.Arguments = `-c ${helpers.quoteProcessArg(cmdLine)}`;
                    }

                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;

                    const p = new System.Diagnostics.Process();
                    p.StartInfo = psi;
                    p.Start();

                    running.push({
                        process: p,
                        id: task.id,
                        logFile: logFile,
                        startTime: Date.now()
                    });
                } catch (e) {
                    Logger.ELog(`Failed to start task ${task.id}: ${e}`);
                    results[task.id] = { exitCode: -1, output: e.toString() };
                }
            }

            System.Threading.Thread.Sleep(100);

            for (let i = running.length - 1; i >= 0; i--) {
                const r = running[i];
                if (r.process.HasExited) {
                    const exitCode = r.process.ExitCode;
                    r.process.Dispose();

                    let output = '';
                    try {
                        if (System.IO.File.Exists(r.logFile)) {
                            output = System.IO.File.ReadAllText(r.logFile);
                            System.IO.File.Delete(r.logFile);
                        }
                    } catch (e) {}

                    results[r.id] = {
                        exitCode: exitCode,
                        output: output,
                        duration: Date.now() - r.startTime
                    };
                    running.splice(i, 1);
                }
            }
        }

        return results;
    }

    function getVideoBitrate(vi) {
        const videoStream0 = vi && vi.VideoStreams && vi.VideoStreams[0];
        let bitrate = videoStream0 ? videoStream0.Bitrate : 0;
        if (!bitrate || bitrate <= 0) {
            let overall = vi.Bitrate || 0;
            if (overall > 0) {
                let calculated = overall;
                const audioStreams = toEnumerableArray(vi.AudioStreams, 64);
                if (audioStreams.length) {
                    for (let i = 0; i < audioStreams.length; i++) {
                        const audio = audioStreams[i];
                        if (!audio) continue;
                        if (audio.Bitrate > 0) calculated -= audio.Bitrate;
                        else calculated -= overall * 0.05;
                    }
                }
                bitrate = calculated;
            }
        }
        return bitrate || 0;
    }

    function getEstimatedAudioSize(ffmpegModel, duration) {
        if (!ffmpegModel || !ffmpegModel.AudioStreams) return 0;
        let totalBitrate = 0;
        const audioStreams = toEnumerableArray(ffmpegModel.AudioStreams);

        const sourceInfo = {};
        if (ffmpegModel.VideoInfo && ffmpegModel.VideoInfo.AudioStreams) {
            const sourceAudio = toEnumerableArray(ffmpegModel.VideoInfo.AudioStreams);
            for (let i = 0; i < sourceAudio.length; i++) {
                const sa = sourceAudio[i];
                if (sa) {
                    sourceInfo[sa.Index] = {
                        Bitrate: sa.Bitrate,
                        Codec: String(sa.Codec || '').toLowerCase()
                    };
                }
            }
        }

        for (let i = 0; i < audioStreams.length; i++) {
            const stream = audioStreams[i];
            if (!stream || stream.Deleted) continue;

            const src = sourceInfo[stream.Index] || { Bitrate: 0, Codec: '' };
            const sourceBitrate = src.Bitrate || 0;
            const sourceCodec = src.Codec;
            const targetCodec = String(stream.Codec || '').toLowerCase();
            const channels = stream.Channels || 2;

            let isReencode = false;
            if (targetCodec && targetCodec !== 'copy' && targetCodec !== sourceCodec) {
                isReencode = true;
            }

            const audioParams = toEnumerableArray(stream.EncodingParameters, 2000);
            let configuredBitrate = 0;
            for (let j = 0; j < audioParams.length - 1; j++) {
                if (/^-b(?::a(?::\d+)?)?$/.test(String(audioParams[j]))) {
                    const bitrateText = String(audioParams[j + 1]);
                    const value = parseFloat(bitrateText);
                    const multiplier = /m$/i.test(bitrateText) ? 1000000 : /k$/i.test(bitrateText) ? 1000 : 1;
                    if (value > 0) configuredBitrate = value * multiplier;
                }
            }
            if (configuredBitrate > 0) {
                totalBitrate += configuredBitrate;
                continue;
            }

            let estimatedStreamBitrate = stream.Bitrate || 0;

            if (isReencode) {
                if (estimatedStreamBitrate === 0 || estimatedStreamBitrate === sourceBitrate) {
                    if (targetCodec.indexOf('ac3') >= 0 || targetCodec.indexOf('eac3') >= 0) {
                        estimatedStreamBitrate = channels >= 6 ? 640000 : 256000;
                    } else if (targetCodec.indexOf('aac') >= 0) {
                        estimatedStreamBitrate = channels >= 6 ? 384000 : 128000;
                    } else if (targetCodec.indexOf('mp3') >= 0) {
                        estimatedStreamBitrate = 192000;
                    } else if (targetCodec.indexOf('opus') >= 0) {
                        estimatedStreamBitrate = channels >= 6 ? 192000 : 96000;
                    } else {
                        estimatedStreamBitrate = (channels / 2) * 128000;
                    }
                }
            } else {
                if (estimatedStreamBitrate <= 0) estimatedStreamBitrate = sourceBitrate;
                if (estimatedStreamBitrate <= 0) estimatedStreamBitrate = channels * 64000;
            }

            totalBitrate += estimatedStreamBitrate;
        }

        return (totalBitrate * duration) / 8;
    }

    function getReferenceQuality(minValue, targetCodec) {
        // Keep the reference noticeably higher quality than the search range.
        // For software CRF-like scales: lower is better; clamp to 0.
        // For QSV global_quality: lower is better; clamp to 1.
        const q = (parseInt(minValue) || 18) - 8;
        const codec = String(targetCodec || '').toLowerCase();
        if (codec.indexOf('_qsv') >= 0) return Math.max(1, q);
        return Math.max(0, q);
    }

    function calculateAutoTargetVMAF() {
        // Content-aware VMAF targeting
        // Check multiple sources for metadata (Radarr/Sonarr search scripts populate these)
        const metadata = Variables.VideoMetadata || Variables.MovieInfo || Variables.TVShowInfo || {};
        const year = metadata.Year || metadata.year || 2015;

        // Genres can be an array or string
        let genres = metadata.Genres || metadata.genres || [];
        if (typeof genres === 'string') {
            genres = genres.split(/[,|]/).map((g) => g.trim());
        }

        const isAnimation = genres.some(
            (g) =>
                g.toLowerCase().includes('animation') ||
                g.toLowerCase().includes('anime') ||
                g.toLowerCase().includes('cartoon')
        );
        const isDocumentary = genres.some((g) => g.toLowerCase().includes('documentary'));

        let target = 95; // Default balanced target

        if (isAnimation) {
            // Animation can tolerate more compression (less fine detail)
            if (year <= 1995)
                target = 93; // Old cel animation
            else if (year <= 2010) target = 94;
            else target = 95;
        } else if (isDocumentary) {
            // Documentary often has fine details, grain for atmosphere
            target = 96;
        } else {
            // Live action films
            if (year <= 1990)
                target = 93; // Old films with grain
            else if (year <= 2005) target = 94;
            else if (year <= 2015) target = 95;
            else target = 96; // Modern films - preserve more detail
        }

        // HDR content needs higher quality to preserve dynamic range nuances
        if (isHDR || isDolbyVision) {
            target = Math.min(target + 1, 96);
        }

        // 4K content - slightly higher target
        if (width >= 3800) {
            target = Math.min(target + 1, 96);
        }

        const hasMetadata = metadata.Year || metadata.year;
        Logger.ILog(
            `Auto VMAF target: ${target} (year=${year}, animation=${isAnimation}, HDR=${isHDR}, metadata=${hasMetadata ? 'yes' : 'default'})`
        );
        return target;
    }

    function getMaxAcceptableBitrate(w, h) {
        // Max bitrate thresholds based on resolution
        const pixels = w * h;
        if (pixels >= 3840 * 2160) return 25000000; // 4K: 25 Mbps
        if (pixels >= 1920 * 1080) return 12000000; // 1080p: 12 Mbps
        if (pixels >= 1280 * 720) return 6000000; // 720p: 6 Mbps
        return 3000000; // SD: 3 Mbps
    }

    function calculateSamplePositions(totalDuration, count, sampleDur) {
        const positions = [];
        // Avoid first and last 10% of video (often credits/intros)
        const startOffset = Math.max(30, totalDuration * 0.1);
        const endOffset = Math.max(30, totalDuration * 0.1);
        const usableDuration = totalDuration - startOffset - endOffset - sampleDur;

        if (usableDuration <= 0 || count <= 1) {
            // Video too short, take middle
            positions.push(Math.max(10, (totalDuration - sampleDur) / 2));
            return positions;
        }

        const spacing = usableDuration / (count - 1);
        for (let i = 0; i < count; i++) {
            positions.push(startOffset + spacing * i);
        }
        return positions;
    }

    function detectNeedsQsvFilters(filters) {
        const s = String(filters || '')
            .trim()
            .toLowerCase();
        if (!s) return false;
        if (s.indexOf('vpp_qsv') >= 0) return true;
        if (s.indexOf('scale_qsv') >= 0) return true;
        if (s.indexOf('deinterlace_qsv') >= 0) return true;
        if (s.indexOf('tonemap_qsv') >= 0) return true;
        if (s.indexOf('hwupload') >= 0 || s.indexOf('hwdownload') >= 0) return true;
        return /_qsv(?:=|,|:|$)/i.test(s);
    }

    function extractVideoSamples(ffmpegExtract, inputFile, positions, sampleDur) {
        // Provider-style: extract short video-only sample files once, then run encodes/metrics against those.
        // Returns an array of sample descriptors; if extraction fails, entries fall back to seeking into inputFile.

        const tasks = [];
        const taskMap = {}; // map index to temp details

        const pad6 = (n) => ('000000' + String(n)).slice(-6);

        for (let i = 0; i < (positions || []).length; i++) {
            const pos = positions[i];
            const sec = Math.max(0, Math.floor(pos || 0));
            const sampleName = `sample_${pad6(sec)}`;
            const samplePath = `${Flow.TempPath}/${sampleName}.mkv`;

            try {
                if (System.IO.File.Exists(samplePath)) System.IO.File.Delete(samplePath);
            } catch (e) {}

            const args = [
                '-hide_banner',
                '-loglevel',
                'error',
                '-nostats',
                '-y',
                '-ss',
                String(sec),
                '-i',
                inputFile,
                '-t',
                String(sampleDur),
                '-map',
                '0:v:0',
                '-an',
                '-sn',
                '-c:v',
                'copy',
                '-map_chapters',
                '-1',
                '-map_metadata',
                '-1',
                samplePath
            ];

            tasks.push({ id: i, command: ffmpegExtract, args: args });
            taskMap[i] = { pos, sec, sampleName, samplePath };
        }

        const results = executeBatch(tasks, MaxParallel);
        const finalSamples = [];

        for (let i = 0; i < positions.length; i++) {
            const t = taskMap[i];
            const res = results[i];

            let extracted = false;
            if (res && res.exitCode === 0 && System.IO.File.Exists(t.samplePath)) {
                try {
                    const fi = new System.IO.FileInfo(t.samplePath);
                    if (fi.Length > 0) extracted = true;
                } catch (e) {}
            }

            if (extracted) {
                finalSamples.push({
                    pos: t.pos,
                    inputFile: t.samplePath,
                    seekSeconds: 0,
                    durationSeconds: sampleDur,
                    isTempSample: true,
                    key: t.sampleName
                });
            } else {
                try {
                    if (System.IO.File.Exists(t.samplePath)) System.IO.File.Delete(t.samplePath);
                } catch (e) {}
                finalSamples.push({
                    pos: t.pos,
                    inputFile: inputFile,
                    seekSeconds: t.sec,
                    durationSeconds: sampleDur,
                    isTempSample: false,
                    key: t.sampleName
                });
            }
        }

        return replaceDamagedSamples(ffmpegExtract, inputFile, finalSamples, sampleDur);
    }

    function countDecodedFrames(ffmpegPath, sample) {
        // Decodes the sample once. Returns -1 when the count cannot be read.
        const args = ['-hide_banner', '-nostats', '-loglevel', 'error'];
        if (sample.seekSeconds && sample.seekSeconds > 0) args.push('-ss', String(sample.seekSeconds));
        args.push('-i', sample.inputFile);
        // Same window as the encodes and the metric: stream copies can start at an earlier keyframe.
        args.push('-t', String(sample.durationSeconds));
        args.push('-map', '0:v:0', '-f', 'null', '-progress', 'pipe:1', '-');
        const res = executeBatch([{ id: 0, command: ffmpegPath, args: args }], 1)[0];
        if (!res) return -1;
        // Damaged streams can end with a non-zero exit code; the progress lines still give the count.
        const matches = String(res.output || '').match(/frame=\s*(\d+)/g);
        if (!matches || matches.length === 0) return -1;
        return parseInt(matches[matches.length - 1].replace(/\D/g, ''), 10);
    }

    function replaceDamagedSamples(ffmpegPath, inputFile, samples, sampleDur) {
        // A sample on a damaged part of the source decodes fewer frames than its duration. Its reference
        // and its encodes are then short as well, and the metric check rejects it. Move such a sample to
        // a nearby intact position before the quality search; keep it when no intact position is found.
        const expected = sampleDur * fps;
        const required = Math.max(1, Math.floor(expected * 0.85));
        const lastStart = Math.max(0, duration - sampleDur - 1);
        const pad6 = (n) => ('000000' + String(n)).slice(-6);
        const result = [];
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i];
            const frames = countDecodedFrames(ffmpegPath, sample);
            if (frames < 0 || frames >= required) {
                result.push(sample);
                continue;
            }
            const start = Math.floor(sample.pos || 0);
            let replacement = null;
            const steps = [1, -1, 2, -2, 3, -3];
            for (let k = 0; k < steps.length && !replacement; k++) {
                const sec = start + steps[k] * Math.ceil(sampleDur * 2);
                if (sec < 0 || sec > lastStart) continue;
                const name = `sample_${pad6(sec)}`;
                const path = `${Flow.TempPath}/${name}.mkv`;
                const extract = executeBatch(
                    [
                        {
                            id: 0,
                            command: ffmpegPath,
                            args: [
                                '-hide_banner',
                                '-loglevel',
                                'error',
                                '-nostats',
                                '-y',
                                '-ss',
                                String(sec),
                                '-i',
                                inputFile,
                                '-t',
                                String(sampleDur),
                                '-map',
                                '0:v:0',
                                '-an',
                                '-sn',
                                '-c:v',
                                'copy',
                                '-map_chapters',
                                '-1',
                                '-map_metadata',
                                '-1',
                                path
                            ]
                        }
                    ],
                    1
                )[0];
                if (!extract || extract.exitCode !== 0 || !System.IO.File.Exists(path)) continue;
                const candidate = {
                    pos: sec,
                    inputFile: path,
                    seekSeconds: 0,
                    durationSeconds: sampleDur,
                    isTempSample: true,
                    key: name
                };
                const candidateFrames = countDecodedFrames(ffmpegPath, candidate);
                if (candidateFrames >= required) {
                    replacement = candidate;
                    Logger.WLog(
                        `Sample at ${start}s decodes ${frames}/${Math.round(expected)} frames (damaged source); ` +
                            `using ${sec}s instead (${candidateFrames} frames)`
                    );
                } else {
                    try {
                        System.IO.File.Delete(path);
                    } catch (e) {}
                }
            }
            if (replacement) {
                if (sample.isTempSample) {
                    try {
                        System.IO.File.Delete(sample.inputFile);
                    } catch (e) {}
                }
                result.push(replacement);
            } else {
                Logger.WLog(
                    `Sample at ${start}s decodes ${frames}/${Math.round(expected)} frames; no intact position near it`
                );
                result.push(sample);
            }
        }
        return result;
    }

    function analyzeLuminance(ffmpeg, inputFile, positions, _sampleDur) {
        // Analyze average luminance across sample positions using signalstats filter
        // Returns average Y (luma) value 0-255, or -1 on failure
        const luminanceValues = [];

        for (let i = 0; i < Math.min(positions.length, 3); i++) {
            // Limit to 3 samples for speed
            const pos = positions[i];

            try {
                // Use signalstats filter to get average luminance (YAVG)
                // Only analyze 2 seconds for speed
                const metadataFile = System.IO.Path.Combine(
                    Flow.TempPath,
                    'autoquality_signalstats_' + Flow.NewGuid() + '.txt'
                );
                let output = '';
                try {
                    const args = [
                        '-hide_banner',
                        '-loglevel',
                        'error',
                        '-ss',
                        String(Math.floor(pos)),
                        '-i',
                        inputFile,
                        '-t',
                        '2',
                        '-vf',
                        'signalstats,metadata=print:file=' + escapeFfmpegFilterArgValue(metadataFile),
                        '-f',
                        'null',
                        '-'
                    ];

                    let result = null;
                    try {
                        result = helpers.executeSilently(ffmpeg, args, 60);
                        if (!result || result.completed === false)
                            throw new Error((result && result.standardError) || 'silent execute failed');
                        output = (result.standardOutput || '') + '\n' + (result.standardError || '');
                    } catch (e) {
                        // Fallback: still keep output quiet by writing metadata to a file.
                        result = Flow.Execute({ command: ffmpeg, argumentList: args, timeout: 60 });
                        output =
                            (result.output || '') +
                            '\n' +
                            (result.standardOutput || '') +
                            '\n' +
                            (result.standardError || '');
                    }

                    if (System.IO.File.Exists(metadataFile)) {
                        output += '\n' + System.IO.File.ReadAllText(metadataFile);
                    }
                } finally {
                    try {
                        if (System.IO.File.Exists(metadataFile)) System.IO.File.Delete(metadataFile);
                    } catch (e) {}
                }

                // Parse YAVG values from output
                // Format: lavfi.signalstats.YAVG=123.456
                const yavgMatches = output.matchAll(/YAVG[=:](\d+\.?\d*)/gi);
                const yavgValues = [];
                for (const match of yavgMatches) {
                    const val = parseFloat(match[1]);
                    if (!isNaN(val) && val >= 0 && val <= 255) {
                        yavgValues.push(val);
                    }
                }

                if (yavgValues.length > 0) {
                    // Average the YAVG values from this sample
                    const sampleAvg = yavgValues.reduce((a, b) => a + b, 0) / yavgValues.length;
                    luminanceValues.push(sampleAvg);
                    Logger.DLog(`Luminance sample ${i + 1} at ${Math.round(pos)}s: avg Y = ${sampleAvg.toFixed(1)}`);
                }
            } catch (err) {
                Logger.DLog(`Luminance analysis failed for sample ${i + 1}: ${err}`);
            }
        }

        if (luminanceValues.length === 0) {
            return -1;
        }

        // Return overall average luminance
        const overallAvg = luminanceValues.reduce((a, b) => a + b, 0) / luminanceValues.length;
        return overallAvg;
    }

    function encodeReferenceSamplesForAutoQuality(
        ffmpegEncode,
        samples,
        sampleDur,
        use10Bit,
        videoStream,
        encoder,
        upstreamFilters,
        referenceQuality
    ) {
        // Pre-encode high-quality reference samples (only used when upstream filters require QSV filters).
        // Returns array of {key, pos, path, filterMode, activeFilters}.
        const tempDir = Flow.TempPath;
        const results = [];

        const upstreamFiltersStr = String(upstreamFilters || '').trim();

        function getQualityArgForSampling(codec) {
            const base = getCRFArgument(String(codec || ''));
            if (base === '-global_quality') return '-global_quality:v';
            return base;
        }

        const encSig = String(encoder || '').toLowerCase();
        const outputIsQsvEncoder = encSig.indexOf('_qsv') >= 0;
        const qualityArg = getQualityArgForSampling(encoder);

        function buildBaseEncodeTokens() {
            const raw = toEnumerableArray(videoStream && videoStream.EncodingParameters, 5000)
                .map(safeTokenString)
                .filter((x) => x);
            const kept = [];
            const encoderToken = String(encoder || '')
                .trim()
                .toLowerCase();

            for (let i = 0; i < raw.length; i++) {
                const t = String(raw[i] || '').replace(/\{index\}/gi, '0');
                if (!t) continue;
                if (encoderToken && String(t).trim().toLowerCase() === encoderToken) continue;

                if (t === '-vf' || t === '-filter_complex') {
                    i++;
                    continue;
                }
                if (t === '-pix_fmt') {
                    i++;
                    continue;
                }
                if (
                    t === '-loglevel' ||
                    t === '-ss' ||
                    t === '-t' ||
                    t === '-i' ||
                    t === '-map' ||
                    t === '-map_chapters'
                ) {
                    i++;
                    continue;
                }

                if (t === '-crf' || t.startsWith('-crf')) {
                    i++;
                    continue;
                }
                if (t === '-cq' || t.startsWith('-cq')) {
                    i++;
                    continue;
                }
                if (t === '-qp' || t.startsWith('-qp') || t.startsWith('-qp_i')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-preset')) {
                    i++;
                    continue;
                }
                if (t === '-global_quality' || t.startsWith('-global_quality')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-filter:v')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-c:v')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-pix_fmt')) {
                    i++;
                    continue;
                }
                if (t === '-an' || t === '-sn' || t === '-dn' || t === '-y' || t === '-hide_banner' || t === '-nostats')
                    continue;

                kept.push(t);
            }

            kept.push('-c:v', String(encoder), '-preset:v', String(Preset));
            if (encSig.indexOf('_qsv') >= 0) {
                // GPU filters already set the surface format. A software pix_fmt
                // here makes FFmpeg insert an invalid QSV -> software conversion.
                if (!detectNeedsQsvFilters(upstreamFiltersStr)) {
                    const pf = use10Bit ? 'p010le' : 'nv12';
                    kept.push('-pix_fmt', pf);
                }
            } else {
                const pf = use10Bit ? 'yuv420p10le' : 'yuv420p';
                kept.push('-pix_fmt', pf);
                kept.push('-preset', Preset);
            }

            return kept;
        }

        const baseEncodeTokens = buildBaseEncodeTokens();

        function isHwuploadSegment(seg) {
            return /^hwupload(=|$)/i.test(String(seg || '').trim());
        }
        function isHwdownloadSegment(seg) {
            return /^hwdownload(=|$)/i.test(String(seg || '').trim());
        }
        function isQsvFilterSegment(seg) {
            const s = String(seg || '')
                .trim()
                .toLowerCase();
            if (!s) return false;
            if (
                s.startsWith('vpp_qsv') ||
                s.startsWith('scale_qsv') ||
                s.startsWith('deinterlace_qsv') ||
                s.startsWith('tonemap_qsv')
            )
                return true;
            if (/^[a-z0-9_]+_qsv(=|$)/.test(s)) return true;
            return false;
        }

        function buildSamplingFilterGraph(filters, wantSoftwareFrames) {
            let vf = String(filters || '').trim();
            if (!vf) return '';
            const qsvRequired = detectNeedsQsvFilters(vf);
            if (!qsvRequired) return vf;

            const segments = splitFilterChain(vf);
            if (segments.length === 0) return '';

            const uploadFmt = sourceBitDepth >= 10 ? 'p010le' : 'nv12';
            let firstQsv = -1;
            for (let i = 0; i < segments.length; i++) {
                if (isQsvFilterSegment(segments[i])) {
                    firstQsv = i;
                    break;
                }
            }
            if (firstQsv < 0) firstQsv = 0;

            let hasHwuploadBefore = false;
            for (let i = 0; i < firstQsv; i++) {
                if (isHwuploadSegment(segments[i])) {
                    hasHwuploadBefore = true;
                    break;
                }
            }
            if (!hasHwuploadBefore) {
                segments.splice(firstQsv, 0, `format=${uploadFmt}`, 'hwupload=extra_hw_frames=64');
            }

            if (wantSoftwareFrames) {
                let lastQsv = -1;
                for (let i = segments.length - 1; i >= 0; i--) {
                    if (isQsvFilterSegment(segments[i])) {
                        lastQsv = i;
                        break;
                    }
                }
                if (lastQsv < 0) lastQsv = segments.length - 1;

                let hasHwdownloadAfter = false;
                for (let i = lastQsv + 1; i < segments.length; i++) {
                    if (isHwdownloadSegment(segments[i])) {
                        hasHwdownloadAfter = true;
                        break;
                    }
                }
                if (!hasHwdownloadAfter) {
                    const downloadFmt = use10Bit ? 'p010le' : 'nv12';
                    const pixFmt = use10Bit ? 'yuv420p10le' : 'yuv420p';
                    if (downloadFmt === pixFmt) {
                        segments.splice(lastQsv + 1, 0, 'hwdownload', `format=${downloadFmt}`);
                    } else {
                        segments.splice(lastQsv + 1, 0, 'hwdownload', `format=${downloadFmt}`, `format=${pixFmt}`);
                    }
                }
            }

            return segments.join(',');
        }

        Logger.DLog(`Pre-encoding ${samples.length} reference samples at quality ${referenceQuality} (${encoder})...`);

        function buildEncodeArgs(sample, qValue, outputFile, filters) {
            const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-y'];
            const qsvRequired = detectNeedsQsvFilters(filters);
            if (qsvRequired) {
                args.push('-init_hw_device', 'qsv=qsv', '-filter_hw_device', 'qsv');
            }
            if (sample.seekSeconds && sample.seekSeconds > 0) args.push('-ss', String(sample.seekSeconds));
            args.push('-i', sample.inputFile);
            args.push('-t', String(sampleDur));
            args.push('-map', '0:v:0');
            const vf = buildSamplingFilterGraph(filters, !outputIsQsvEncoder);
            if (vf) {
                args.push('-vf', vf);
            }
            for (let i = 0; i < baseEncodeTokens.length; i++) args.push(baseEncodeTokens[i]);
            args.push(qualityArg, String(qValue));
            args.push('-an', '-sn', outputFile);
            return args;
        }

        const tasks = [];

        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i];
            const referencePath = `${tempDir}/${sample.key}_reference.mkv`;
            const activeFilters = upstreamFiltersStr;
            const filterMode = 'upstream';

            tasks.push({
                id: i,
                command: ffmpegEncode,
                args: buildEncodeArgs(sample, referenceQuality, referencePath, activeFilters),
                sample: sample,
                referencePath: referencePath,
                activeFilters: activeFilters,
                filterMode: filterMode
            });
        }

        const batchResults = executeBatch(tasks, MaxParallel);

        for (let i = 0; i < tasks.length; i++) {
            const t = tasks[i];
            const res = batchResults[t.id];

            if (res.exitCode !== 0) {
                Logger.WLog(`Reference sample ${t.sample.key} failed: ${res.output.slice(-2000)}`);
            } else {
                results.push({
                    key: t.sample.key,
                    pos: t.sample.pos,
                    path: t.referencePath,
                    filterMode: t.filterMode,
                    activeFilters: t.activeFilters
                });
            }
        }

        if (results.length === 0) {
            Logger.ELog('Failed to encode any reference samples');
        } else {
            Logger.DLog(`Successfully pre-encoded ${results.length}/${samples.length} reference samples`);
            // Log reference sample details to help diagnose VMAF issues
            for (let i = 0; i < results.length; i++) {
                const r = results[i];
                let sizeKB = 0;
                try {
                    const fi = new System.IO.FileInfo(r.path);
                    if (fi.Exists) sizeKB = Math.round(fi.Length / 1024);
                } catch (e) {}
                Logger.DLog(
                    `  Reference ${i + 1}: ${r.key} -> ${r.path} (${sizeKB}KB, quality=${referenceQuality}, filterMode=${r.filterMode})`
                );
            }
        }

        return results;
    }

    function measureQualityAtQualityValue(
        ffmpegEncode,
        ffmpegMetric,
        samples,
        qualityValue,
        videoStream,
        encoder,
        sampleDur,
        use10Bit,
        metric,
        upstreamFilters,
        referenceMode,
        referenceSamples,
        batchesCompleted,
        estimatedTotalBatches
    ) {
        const tempDir = Flow.TempPath;
        const scores = [];
        let totalEncodedBytes = 0;
        let totalEncodedSeconds = 0;

        if (!samples || samples.length === 0) {
            Logger.ELog('No samples available for quality measurement');
            return null;
        }

        // Helper to update progress based on batch completion
        function updateProgress(additionalBatches) {
            const progress = ((batchesCompleted + additionalBatches) / estimatedTotalBatches) * 100.0;
            if (typeof Flow.PartPercentageUpdate === 'function') {
                Flow.PartPercentageUpdate(Math.min(progress, 100));
            }
        }

        const upstreamFiltersStr = String(upstreamFilters || '').trim();
        const encSig = String(encoder || '').toLowerCase();
        const outputIsQsvEncoder = encSig.indexOf('_qsv') >= 0;

        function getQualityArgForSampling(codec) {
            const base = getCRFArgument(String(codec || ''));
            if (base === '-global_quality') return '-global_quality:v';
            return base;
        }

        const qualityArg = getQualityArgForSampling(encoder);

        function buildBaseEncodeTokens() {
            const raw = toEnumerableArray(videoStream && videoStream.EncodingParameters, 5000)
                .map(safeTokenString)
                .filter((x) => x);
            const kept = [];
            const encoderToken = String(encoder || '')
                .trim()
                .toLowerCase();

            for (let i = 0; i < raw.length; i++) {
                const t = String(raw[i] || '').replace(/\{index\}/gi, '0');
                if (!t) continue;
                if (encoderToken && String(t).trim().toLowerCase() === encoderToken) continue;

                if (t === '-vf' || t === '-filter_complex') {
                    i++;
                    continue;
                }
                if (t === '-pix_fmt') {
                    i++;
                    continue;
                }
                if (
                    t === '-loglevel' ||
                    t === '-ss' ||
                    t === '-t' ||
                    t === '-i' ||
                    t === '-map' ||
                    t === '-map_chapters'
                ) {
                    i++;
                    continue;
                }

                if (t === '-crf' || t.startsWith('-crf')) {
                    i++;
                    continue;
                }
                if (t === '-cq' || t.startsWith('-cq')) {
                    i++;
                    continue;
                }
                if (t === '-qp' || t.startsWith('-qp') || t.startsWith('-qp_i')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-preset')) {
                    i++;
                    continue;
                }
                if (t === '-global_quality' || t.startsWith('-global_quality')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-filter:v')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-c:v')) {
                    i++;
                    continue;
                }
                if (t.startsWith('-pix_fmt')) {
                    i++;
                    continue;
                }
                if (t === '-an' || t === '-sn' || t === '-dn' || t === '-y' || t === '-hide_banner' || t === '-nostats')
                    continue;

                kept.push(t);
            }

            kept.push('-c:v', String(encoder), '-preset:v', String(Preset));
            if (encSig.indexOf('_qsv') >= 0) {
                // GPU filters already set the surface format. A software pix_fmt
                // here makes FFmpeg insert an invalid QSV -> software conversion.
                if (!detectNeedsQsvFilters(upstreamFiltersStr)) {
                    const pf = use10Bit ? 'p010le' : 'nv12';
                    kept.push('-pix_fmt', pf);
                }
            } else {
                const pf = use10Bit ? 'yuv420p10le' : 'yuv420p';
                kept.push('-pix_fmt', pf);
                kept.push('-preset', Preset);
            }

            return kept;
        }

        const baseEncodeTokens = buildBaseEncodeTokens();

        function isHwuploadSegment(seg) {
            return /^hwupload(=|$)/i.test(String(seg || '').trim());
        }
        function isHwdownloadSegment(seg) {
            return /^hwdownload(=|$)/i.test(String(seg || '').trim());
        }
        function isQsvFilterSegment(seg) {
            const s = String(seg || '')
                .trim()
                .toLowerCase();
            if (!s) return false;
            if (
                s.startsWith('vpp_qsv') ||
                s.startsWith('scale_qsv') ||
                s.startsWith('deinterlace_qsv') ||
                s.startsWith('tonemap_qsv')
            )
                return true;
            if (/^[a-z0-9_]+_qsv(=|$)/.test(s)) return true;
            return false;
        }

        function buildSamplingFilterGraph(filters, wantSoftwareFrames) {
            let vf = String(filters || '').trim();
            if (!vf) return '';
            const qsvRequired = detectNeedsQsvFilters(vf);
            if (!qsvRequired) return vf;

            const segments = splitFilterChain(vf);
            if (segments.length === 0) return '';

            const uploadFmt = sourceBitDepth >= 10 ? 'p010le' : 'nv12';
            let firstQsv = -1;
            for (let i = 0; i < segments.length; i++) {
                if (isQsvFilterSegment(segments[i])) {
                    firstQsv = i;
                    break;
                }
            }
            if (firstQsv < 0) firstQsv = 0;

            let hasHwuploadBefore = false;
            for (let i = 0; i < firstQsv; i++) {
                if (isHwuploadSegment(segments[i])) {
                    hasHwuploadBefore = true;
                    break;
                }
            }
            if (!hasHwuploadBefore) {
                segments.splice(firstQsv, 0, `format=${uploadFmt}`, 'hwupload=extra_hw_frames=64');
            }

            if (wantSoftwareFrames) {
                let lastQsv = -1;
                for (let i = segments.length - 1; i >= 0; i--) {
                    if (isQsvFilterSegment(segments[i])) {
                        lastQsv = i;
                        break;
                    }
                }
                if (lastQsv < 0) lastQsv = segments.length - 1;

                let hasHwdownloadAfter = false;
                for (let i = lastQsv + 1; i < segments.length; i++) {
                    if (isHwdownloadSegment(segments[i])) {
                        hasHwdownloadAfter = true;
                        break;
                    }
                }
                if (!hasHwdownloadAfter) {
                    const downloadFmt = use10Bit ? 'p010le' : 'nv12';
                    const pixFmt = use10Bit ? 'yuv420p10le' : 'yuv420p';
                    if (downloadFmt === pixFmt) {
                        segments.splice(lastQsv + 1, 0, 'hwdownload', `format=${downloadFmt}`);
                    } else {
                        segments.splice(lastQsv + 1, 0, 'hwdownload', `format=${downloadFmt}`, `format=${pixFmt}`);
                    }
                }
            }

            return segments.join(',');
        }

        function buildEncodeArgs(sample, qValue, outputFile, filters) {
            const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-y'];
            const qsvRequired = detectNeedsQsvFilters(filters);
            if (qsvRequired) {
                args.push('-init_hw_device', 'qsv=qsv', '-filter_hw_device', 'qsv');
            }
            if (sample.seekSeconds && sample.seekSeconds > 0) args.push('-ss', String(sample.seekSeconds));
            args.push('-i', sample.inputFile);
            args.push('-t', String(sampleDur));
            args.push('-map', '0:v:0');
            const vf = buildSamplingFilterGraph(filters, !outputIsQsvEncoder);
            if (vf) {
                args.push('-vf', vf);
            }
            for (let i = 0; i < baseEncodeTokens.length; i++) args.push(baseEncodeTokens[i]);
            args.push(qualityArg, String(qValue));
            args.push('-an', '-sn', outputFile);
            return args;
        }

        const refByKey = {};
        if (referenceSamples && referenceSamples.length) {
            for (let i = 0; i < referenceSamples.length; i++) {
                const r = referenceSamples[i];
                if (r && r.key) refByKey[r.key] = r;
            }
        }

        let vmafNSubsample = 1;
        try {
            const desired = parseFloat(Variables.AutoQuality_VmafFps || Variables.VmafFps || 0);
            if (metric === 'VMAF' && desired > 0 && fps > 0) {
                vmafNSubsample = Math.max(1, Math.round(fps / desired));
            }
        } catch (e) {}

        // Build metric filter with log file output to avoid needing -loglevel info
        function buildMetricFilter(metricType, logFilePath) {
            const escapedPath = escapeFfmpegFilterArgValue(logFilePath);
            if (metricType === 'VMAF') {
                return (
                    'libvmaf=n_threads=4' +
                    (vmafNSubsample > 1 ? ':n_subsample=' + vmafNSubsample : '') +
                    ':shortest=1:eof_action=endall:log_path=' +
                    escapedPath +
                    ':log_fmt=json'
                );
            } else {
                // SSIM with stats_file
                return 'ssim=stats_file=' + escapedPath;
            }
        }

        const encodeTasks = [];
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i];
            const encodedSample = `${tempDir}/${sample.key}_encoded_quality_${qualityValue}.mkv`;

            const ref = refByKey[sample.key];
            const activeFilters = (ref && ref.activeFilters) || upstreamFiltersStr;

            encodeTasks.push({
                id: i,
                command: ffmpegEncode,
                args: buildEncodeArgs(sample, qualityValue, encodedSample, activeFilters),
                sample: sample,
                encodedSample: encodedSample,
                ref: ref,
                activeFilters: activeFilters
            });
        }

        const encodeResults = executeBatch(encodeTasks, MaxParallel);

        // Update progress: encode batch complete (0.5 of this iteration's 2 batches)
        updateProgress(0.5);

        const metricTasks = [];
        const validEncodedSamples = [];

        for (let i = 0; i < samples.length; i++) {
            const task = encodeTasks[i];
            const res = encodeResults[i];

            if (res.exitCode !== 0) {
                Logger.WLog(
                    `Failed to encode sample (${task.sample.key}) at quality ${qualityValue}. Output: ${res.output.substring(0, 100)}...`
                );
                continue;
            }

            try {
                const fi = new System.IO.FileInfo(task.encodedSample);
                if (fi.Exists) {
                    totalEncodedBytes += fi.Length;
                    totalEncodedSeconds += sampleDur;
                }
            } catch (e) {}

            const ref = task.ref;
            const filterMode = (ref && ref.filterMode) || (upstreamFiltersStr ? 'upstream' : 'none');

            if (filterMode === 'software-fallback') Variables.AutoQuality_FilterMode = 'software-fallback';
            else if (!Variables.AutoQuality_FilterMode)
                Variables.AutoQuality_FilterMode = upstreamFiltersStr ? 'upstream' : 'none';

            const applyRefFiltersInMetric = referenceMode === 'filtered-in-metric' && upstreamFiltersStr;
            const refChain = applyRefFiltersInMetric
                ? `setpts=PTS-STARTPTS,${upstreamFiltersStr},scale=flags=bicubic`
                : 'setpts=PTS-STARTPTS,scale=flags=bicubic';

            // Create unique log file for this metric measurement
            const metricLogFile = `${tempDir}/${task.sample.key}_metric_q${qualityValue}.log`;
            const currentMetricFilter = buildMetricFilter(metric, metricLogFile);
            const filterComplex = `[0:v]setpts=PTS-STARTPTS,scale=flags=bicubic[distorted];[1:v]${refChain}[reference];[distorted][reference]${currentMetricFilter}`;

            // Use -loglevel error and -nostats to suppress verbose output
            // Score is captured via log file instead of stdout
            const metricArgs = ['-hide_banner', '-loglevel', 'error', '-nostats', '-y', '-i', task.encodedSample];

            if (referenceMode === 'encoded') {
                const referencePath = ref && ref.path;
                if (!referencePath) {
                    Logger.WLog(`Missing reference for sample ${task.sample.key}`);
                    continue;
                }
                metricArgs.push('-i', referencePath);
            } else {
                if (task.sample.seekSeconds && task.sample.seekSeconds > 0)
                    metricArgs.push('-ss', String(task.sample.seekSeconds));
                metricArgs.push('-t', String(sampleDur));
                metricArgs.push('-i', task.sample.inputFile);
            }

            metricArgs.push('-filter_complex', filterComplex, '-f', 'null', '-');

            // Diagnostic: log file sizes to help debug VMAF mismatches
            let distSize = 0;
            let refSize = 0;
            try {
                const distFi = new System.IO.FileInfo(task.encodedSample);
                if (distFi.Exists) distSize = distFi.Length;
            } catch (e) {}
            try {
                const refPath = ref && ref.path;
                if (refPath) {
                    const refFi = new System.IO.FileInfo(refPath);
                    if (refFi.Exists) refSize = refFi.Length;
                }
            } catch (e) {}
            Logger.DLog(
                `VMAF comparison: distorted=${task.encodedSample} (${Math.round(distSize / 1024)}KB), ` +
                    `reference=${ref && ref.path} (${Math.round(refSize / 1024)}KB)`
            );

            metricTasks.push({
                id: i,
                command: ffmpegMetric,
                args: metricArgs,
                sample: task.sample,
                encodedSample: task.encodedSample,
                metricLogFile: metricLogFile
            });

            validEncodedSamples.push(task.encodedSample);
        }

        // Log first VMAF command for debugging
        if (metricTasks.length > 0) {
            const firstTask = metricTasks[0];
            Logger.DLog(
                `VMAF command (sample 1): ${firstTask.command} ${firstTask.args.map((a) => (a.indexOf(' ') >= 0 ? '"' + a + '"' : a)).join(' ')}`
            );
        }

        const metricResults = executeBatch(metricTasks, MaxParallel);

        // Update progress: metric batch complete (full 2 batches for this iteration)
        updateProgress(2);

        for (let i = 0; i < metricTasks.length; i++) {
            const t = metricTasks[i];
            const res = metricResults[t.id];

            cleanupFiles([t.encodedSample]);

            if (res.exitCode !== 0) {
                Logger.WLog(
                    `Error measuring quality for sample ${t.sample.key}. Output: ${(res.output || '').substring(0, 100)}...`
                );
                cleanupFiles([t.metricLogFile]);
                continue;
            }

            // Read score from log file instead of stdout
            let score = null;
            try {
                if (System.IO.File.Exists(t.metricLogFile)) {
                    const logContent = System.IO.File.ReadAllText(t.metricLogFile);
                    if (metric === 'VMAF') {
                        const metricData = JSON.parse(logContent);
                        const measuredFrames = metricData.frames ? metricData.frames.length : 0;
                        const requiredFrames = Math.max(1, Math.floor((sampleDur * fps * 0.85) / vmafNSubsample));
                        if (measuredFrames < requiredFrames) {
                            throw new Error(
                                `Incomplete sample: ${measuredFrames} metric frames; need ${requiredFrames}`
                            );
                        }
                        // Parse JSON output from libvmaf
                        // Format: {"pooled_metrics":{"integer_adm2":{...},"vmaf":{"min":X,"max":X,"mean":X,...}}}
                        // IMPORTANT: libvmaf includes other metrics (integer_adm2, integer_motion, etc.) BEFORE vmaf
                        // so we must specifically match the "vmaf" object's mean, not just any "mean"
                        // Look for "vmaf" followed by an object containing "mean"
                        const vmafMeanMatch = logContent.match(
                            /"vmaf"\s*:\s*\{[^}]*"mean"\s*:\s*([0-9]+(?:\.[0-9]+)?)/
                        );
                        if (vmafMeanMatch) {
                            score = parseFloat(vmafMeanMatch[1]);
                        } else {
                            // Fallback: try older format where vmaf is a direct value
                            const vmafMatch = logContent.match(/"vmaf"\s*:\s*([0-9]+(?:\.[0-9]+)?)/);
                            if (vmafMatch) score = parseFloat(vmafMatch[1]);
                        }
                    } else {
                        // Parse SSIM stats_file output
                        // Format: n:1 Y:0.9999 U:0.9999 V:0.9999 All:0.9999 (per frame)
                        // Compute average of All values
                        const allValues = [];
                        const allRe = /All:([0-9]+(?:\.[0-9]+)?)/g;
                        let m;
                        while ((m = allRe.exec(logContent)) !== null) {
                            const v = parseFloat(m[1]);
                            if (!isNaN(v)) allValues.push(v);
                        }
                        if (allValues.length >= Math.max(1, Math.floor(sampleDur * fps * 0.85))) {
                            let sum = 0;
                            for (let j = 0; j < allValues.length; j++) sum += allValues[j];
                            score = sum / allValues.length;
                        }
                    }
                }
            } catch (e) {
                Logger.WLog(`Failed to read metric log file for sample ${t.sample.key}: ${e}`);
            }

            // Cleanup metric log file
            cleanupFiles([t.metricLogFile]);

            if (score !== null && !isNaN(score)) {
                scores.push(score);
                const scoreDisplay = metric === 'SSIM' ? score.toFixed(4) : score.toFixed(2);
                Logger.DLog(`Sample ${t.id + 1} (${t.sample.key}): ${metric} ${scoreDisplay}`);
            } else {
                Logger.WLog(`Could not parse ${metric} score for sample ${t.sample.key}`);
            }
        }
        cleanupFiles(validEncodedSamples);

        if (scores.length !== samples.length) return null;

        const min = scores.reduce((m, val) => (val < m ? val : m), scores[0]);
        const max = scores.reduce((m, val) => (val > m ? val : m), scores[0]);
        const avg = scores.reduce((s, val) => s + val, 0) / scores.length;

        let score = min;
        if (ScoreAggregation === 'max') score = max;
        else if (ScoreAggregation === 'average') score = avg;

        const bitrate = totalEncodedSeconds > 0 ? totalEncodedBytes / totalEncodedSeconds : 0;

        return { score: score, min: min, max: max, avg: avg, bitrate: bitrate };
    }

    function cleanupFiles(files) {
        for (const file of files) {
            try {
                if (System.IO.File.Exists(file)) {
                    System.IO.File.Delete(file);
                }
            } catch (e) {}
        }
    }

    function applyCRF(videoStream, crf, encoder, preset) {
        const crfArg = getCRFArgument(encoder);
        const ep = videoStream.EncodingParameters;
        if (!ep) return;

        function toArray(list, maxItems) {
            if (!list) return [];
            if (Array.isArray(list)) return list.slice();
            const limit = maxItems || 5000;
            try {
                if (typeof list.GetEnumerator === 'function') {
                    const result = [];
                    const e = list.GetEnumerator();
                    let count = 0;
                    while (e.MoveNext() && count < limit) {
                        result.push(String(e.Current));
                        count++;
                    }
                    return result;
                }
            } catch (e) {}
            return [];
        }

        const args = toArray(ep);
        ep.Clear();

        // Rebuild args, replacing any existing CRF/Preset
        let skipNext = false;

        for (let i = 0; i < args.length; i++) {
            if (skipNext) {
                skipNext = false;
                continue;
            }
            const arg = args[i];
            const lower = arg.toLowerCase();

            const isKnownQualityArg =
                lower === '-crf' ||
                lower.startsWith('-crf:') ||
                lower === '-cq' ||
                lower.startsWith('-cq:') ||
                lower === '-qp' ||
                lower.startsWith('-qp:') ||
                lower === '-qp_i' ||
                lower.startsWith('-qp_i:') ||
                lower === '-global_quality' ||
                lower.startsWith('-global_quality:');

            if (isKnownQualityArg || lower === crfArg || lower.startsWith(crfArg + ':')) {
                skipNext = true;
                continue;
            }

            if (lower === '-preset') {
                skipNext = true;
                continue;
            }

            ep.Add(arg);
        }

        ep.Add(crfArg);
        ep.Add(String(crf));

        if (preset && !encoder.includes('_qsv')) {
            // QSV presets are often handled differently or hardcoded in the node,
            // but for SW encoding we enforce the preset here.
            ep.Add('-preset');
            ep.Add(preset);
        }

        Logger.ILog(`Applied settings: ${crfArg} ${crf}, preset ${preset || 'default'}`);
    }

    function getVideoFilterFromEncodingParameters(videoStream) {
        // In FFmpeg Builder "New mode" the executor may rely on filters being present in EncodingParameters
        // (eg: '-filter:v:0 <chain>'). Prefer this chain for sampling when available so tests match the final pass.
        try {
            const ep = toEnumerableArray(videoStream && videoStream.EncodingParameters, 2000)
                .map(safeTokenString)
                .filter((x) => x);
            Logger.DLog(`getVideoFilterFromEncodingParameters: found ${ep.length} tokens in EncodingParameters`);

            // Debug: show first 20 tokens to help diagnose issues
            if (ep.length > 0) {
                const preview = ep
                    .slice(0, 20)
                    .map((t, i) => `[${i}]${t}`)
                    .join(' ');
                Logger.DLog(`EncodingParameters preview (first 20): ${preview}`);
            }

            for (let i = 0; i < ep.length - 1; i++) {
                const t = String(ep[i] || '');
                if (t === '-vf' || t.startsWith('-filter:v')) {
                    const val = String(ep[i + 1] || '').trim();
                    Logger.DLog(
                        `Found filter arg at index ${i}: '${t}' -> '${val.substring(0, 100)}${val.length > 100 ? '...' : ''}'`
                    );
                    if (val) return val;
                }
            }
            Logger.DLog('No -vf or -filter:v found in EncodingParameters');
        } catch (err) {
            Logger.WLog(`getVideoFilterFromEncodingParameters error: ${err}`);
        }
        return '';
    }

    function getCropFilterFromModel(videoStream) {
        try {
            const crop = videoStream && videoStream.Crop;
            if (crop && crop.Width > 0 && crop.Height > 0) {
                const cx = crop.X !== null && crop.X !== undefined ? crop.X : 0;
                const cy = crop.Y !== null && crop.Y !== undefined ? crop.Y : 0;
                return `crop=${crop.Width}:${crop.Height}:${cx}:${cy}`;
            }
        } catch (err) {}
        return '';
    }

    function getUpstreamVideoFilters(videoStream) {
        const filters = [];

        const addAll = (value) => {
            const items = toEnumerableArray(value, 500);
            for (let i = 0; i < items.length; i++) {
                const s = safeTokenString(items[i]).trim();
                if (!s) continue;
                filters.push(s);
            }
        };

        // FileFlows versions vary: some expose Filter, some Filters/OptionalFilter, sometimes all.
        addAll(videoStream.Filter);
        addAll(videoStream.Filters);
        addAll(videoStream.OptionalFilter);

        // Crop can be stored separately on the model (and later translated to a filter by the builder).
        try {
            const crop = videoStream.Crop;
            if (crop && crop.Width > 0 && crop.Height > 0) {
                const cx = crop.X !== null && crop.X !== undefined ? crop.X : 0;
                const cy = crop.Y !== null && crop.Y !== undefined ? crop.Y : 0;
                filters.unshift(`crop=${crop.Width}:${crop.Height}:${cx}:${cy}`);
            }
        } catch (err) {}

        // Some builder nodes encode filters directly into EncodingParameters (eg: -filter:v:0 scale_qsv=...).
        try {
            const ep = toEnumerableArray(videoStream.EncodingParameters, 2000)
                .map(safeTokenString)
                .filter((x) => x);
            for (let i = 0; i < ep.length - 1; i++) {
                const t = String(ep[i] || '');
                if (t === '-vf' || t.startsWith('-filter:v')) {
                    const val = String(ep[i + 1] || '').trim();
                    if (val) filters.push(val);
                }
            }
        } catch (err) {}

        if (filters.length === 0) return '';

        // De-dupe while preserving order.
        const seen = {};
        const deduped = [];
        for (let i = 0; i < filters.length; i++) {
            const f = filters[i];
            if (seen[f]) continue;
            seen[f] = true;
            deduped.push(f);
        }

        return deduped.join(',');
    }

    function logResultsTable(results, bestCrf, target, metric) {
        if (!results || results.length === 0) return;
        results.sort((a, b) => a.crf - b.crf);

        // Custom padRight to avoid dependency on String.prototype.padEnd (ES2017) which might be missing in some Jint versions
        const padRight = (s, len) => {
            s = String(s);
            while (s.length < len) s += ' ';
            return s;
        };

        const targetStr = metric === 'SSIM' ? target.toFixed(4) : target.toFixed(2);
        const maxSize = parseInt(Variables.MaxFileSize || 0);

        Logger.ILog('');
        Logger.ILog('----------------------------------------------------------------------------------------');
        Logger.ILog(` Auto Quality Results (${metric})`);
        Logger.ILog(` Target: ${targetStr} (${ScoreAggregation})`);
        if (maxSize > 0) {
            Logger.ILog(` Max Size: ${helpers.bytesToGb(maxSize).toFixed(2)} GiB`);
        }
        if (sizeBudget > 0) {
            Logger.ILog(` Size Budget: ${helpers.bytesToGb(sizeBudget).toFixed(2)} GiB`);
        }
        Logger.ILog('----------------------------------------------------------------------------------------');
        Logger.ILog(' CRF  | Score      | Min        | Max        | Avg        | Diff       | Est. Size  | Status');
        Logger.ILog(
            '------|------------|------------|------------|------------|------------|------------|--------------------'
        );

        for (const r of results) {
            const isBest = r.crf === bestCrf;
            const meets = r.score >= target;
            const scoreStr = metric === 'SSIM' ? r.score.toFixed(4) : r.score.toFixed(2);

            const minVal = r.min !== undefined ? r.min : r.score;
            const maxVal = r.max !== undefined ? r.max : r.score;
            const avgVal = r.avg !== undefined ? r.avg : r.score;

            const minStr = metric === 'SSIM' ? minVal.toFixed(4) : minVal.toFixed(2);
            const maxStr = metric === 'SSIM' ? maxVal.toFixed(4) : maxVal.toFixed(2);
            const avgStr = metric === 'SSIM' ? avgVal.toFixed(4) : avgVal.toFixed(2);

            let diff = r.score - target;
            let diffSign = diff > 0 ? '+' : '';
            let diffStr = diffSign + (metric === 'SSIM' ? diff.toFixed(4) : diff.toFixed(2));

            const fits = sizeBudget <= 0 || (r.size > 0 && r.size <= sizeBudget);
            let status = !meets ? 'Quality Fail' : !fits ? 'Size Fail' : 'Pass';
            if (isBest) status += ' (Selected)';

            const pCrf = padRight(r.crf, 4);
            const pScore = padRight(scoreStr, 10);
            const pMin = padRight(minStr, 10);
            const pMax = padRight(maxStr, 10);
            const pAvg = padRight(avgStr, 10);
            const pDiff = padRight(diffStr, 10);
            const pSize = padRight(r.size > 0 ? helpers.bytesToGb(r.size).toFixed(2) + ' GiB' : '-', 10);

            Logger.ILog(` ${pCrf} | ${pScore} | ${pMin} | ${pMax} | ${pAvg} | ${pDiff} | ${pSize} | ${status}`);
        }
        Logger.ILog('========================================================================================');
        Logger.ILog('');
    }
}
