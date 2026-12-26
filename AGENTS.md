# AGENTS.md

This file provides guidance to Agents when working with code in this repository.
After any change, ensure this file is kept up to date.
DRY principles should be respected: helper functions, etc. should be moved to a script in `Scripts/Shared` and properly imported (eg. `import { RadarrVc } from "Shared/RadarrVc";`).

## Public Repository

This is a public, open-source project. All committed files and public reports must be safe to share.

- Do not add credentials, tokens, private keys, personal data, or private setup details to files, commits, pull requests, or comments.
- Use generic examples for host names, addresses, paths, user IDs, and settings. Require private connection values as inputs.
- Keep local settings, backups, logs, and server exports outside the repository. Remove private values before you share reports or test data.
- Check each change for private data before you commit or publish it.
- Always commit and push changes to `origin/main` once linting, formatting, tests, and the private-data check pass. Do not leave completed commits unpushed.
- Use ASD-STE100 Simplified Technical English for user reports, pull requests, and comments.

## Quality & Consistency

### Linting and Formatting

This repository uses ESLint and Prettier to maintain code quality and consistent formatting.

- **Prettier**: Configured with a 4-space indent to match standard FileFlows community scripts.
- **ESLint**: Configured with FileFlows-specific globals (`Logger`, `Variables`, `Flow`, `http`, `System`, etc.).

**Instructions for Agents:**

1. After editing or creating scripts, run `npm run lint:fix` to ensure code quality and apply automatic fixes.
2. Run `npm run format` to ensure the file matches the project's formatting standards.
3. If `lsp_diagnostics` are unavailable or incomplete, these tools are the source of truth for code standards in this repo.

## Project Overview

This repository contains custom FileFlows scripts for media file processing automation. [FileFlows](https://fileflows.com/) is a self-hosted file processing application that uses flow-based workflows. Scripts are written in JavaScript and executed using the [Jint](https://github.com/sebastienros/jint) engine, which also allows .NET interop.

**Source Code**: [github.com/revenz/FileFlows](https://github.com/revenz/FileFlows) but now invalid since the program was made closed source.

## Script Types

FileFlows has three script types ([docs](https://fileflows.com/docs/webconsole/config/extensions/scripts)):

### Flow Scripts

Scripts available as nodes in FileFlows flows. Must follow strict format with comment block and `Script()` entry point. See [Flow Scripts Documentation](https://fileflows.com/docs/scripting/javascript/flow-scripts/).

Community scripts: [community-repository/Scripts/Flow](https://github.com/fileflows/community-repository/tree/main/Scripts/Flow).

### Shared Scripts (`Scripts/Shared/` directory)

Reusable libraries imported by other scripts. Use ES6 module syntax. Official examples: [community-repository/Scripts/Shared](https://github.com/fileflows/community-repository/tree/main/Scripts/Shared)

**CRITICAL GUIDELINES for Shared Scripts:**

1.  **Mandatory Headers**: All Shared scripts MUST include `@name` and `@uid` in their header comment block. FileFlows uses these for registration.
2.  **Avoid Cross-Script Imports**: Shared scripts often fail to import each other correctly (e.g., `import { A } from "Shared/A"` inside `B.js`). Prefer inlining necessary logic or creating standalone, self-contained classes.
3.  **Jint Compatibility (Maximum Reliability)**:
    - **NO `Variables.` in String Literals**: NEVER put the literal text `Variables.` inside a string (e.g., `'Variables.foo'` or `"Variables.bar"`). FileFlows performs replacement on this pattern and it will crash. Use concatenation or template patterns to avoid: `'Vari' + 'ables.foo'` or store the prefix in a variable.
    - **NO Dot Access When a Shorter Variable Name Is a Prefix**: FileFlows rewrites each `Variables.KEY` to `Variables['KEY']` for every variable that exists when a script starts. If `applied_denoise` exists, `Variables.applied_denoise_qsv` becomes `Variables['applied_denoise']_qsv` and the script does not load. Use `Variables['applied_denoise_qsv']` for such names. `Tests/variables.test.mjs` checks this and fails on new collisions.
    - **NO Class Fields**: Do not declare properties at the top of a class. Initialize everything in the `constructor`.
    - **NO Higher-Order Method Callbacks**: Avoid passing internal class methods as callbacks to generic search functions. Jint may struggle with the `this` binding or method reference. Use explicit `for` loops instead.
    - **NO Anonymous Callbacks in Loops**: Jint can sometimes fail parsing anonymous functions inside complex loops or nested blocks. Prefer named methods or simple logic.
    - **NO `extends`**: Inheritance between classes in separate files is unreliable. Use self-contained classes.
    - **NO `static`**: Use instance methods instead.
    - **NO Spread Operator (`...`)**: Use `Object.assign()` or manual loops.
    - **NO Optional Chaining (`?.`)**: Use traditional `&&` null checks.
    - **NO `padStart`**: String prototype `padStart` is often missing; use custom padding logic.
    - **Prefer `indexOf` over `includes`**: For maximum string compatibility.
    - **Wrapped Classes**: Always wrap helper functions in an `export class`, as bare function exports are not standard in community scripts.
    - **ES2015 (ES6) Limit**: The linter is configured to `ecmaVersion: 2015`. Features from ES2016+ (like `?.`, `...`, or class fields) will trigger linting errors.

```javascript
// Correct Format (in Scripts/Shared/RadarrVc.js):
/**
 * @name RadarrVc
 * @uid 37C89BDA-3B3B-4348-AA23-E04C83D9B0F0
 */
export class RadarrVc {
    constructor() {
        this.Prop = 'Value'; // Initialize here, not as a class field
    }
}
```

### System Scripts

Scripts for scheduled tasks or pre-execute tasks. Return truthy/falsey values - falsey stops the action.

## Documentation Maintenance

**CRITICAL**: When creating new scripts or modifying script parameters/behavior, you MUST update the [README.md](./README.md) file.

1.  **New Scripts**: Add a new section under the appropriate category. Include:
    - Description.
    - Configuration (Inputs/Arguments) using a `<details>` block.
    - Variables read/written.
    - Pros/Cons of key settings.
2.  **Modified Scripts**: Update the existing section to reflect changes in parameters, default values, or logic.

## Script Format

### Comment Block Metadata ([docs](https://fileflows.com/docs/scripting/javascript/flow-scripts/))

```javascript
/**
 * @description Brief description of what the script does
 * @author Author Name
 * @revision 1
 * @minimumVersion 1.0.0.0
 * @param {string} ParamName Parameter description
 * @param {int} MaxValue Integer parameter
 * @param {bool} EnableFeature Boolean parameter
 * @param {('option1'|'option2')} SelectParam Single select dropdown
 * @param {('opt1'|'opt2')[]} MultiSelect Multi-select (array)
 * @output Description of output 1
 * @output Description of output 2
 */
function Script(ParamName, MaxValue, EnableFeature, SelectParam, MultiSelect) {
    return 1; // Output number (1-based)
}
```

### Return Values

- `1+` - Follow output connection N (1 = first @output, 2 = second, etc.)
- `0` - Complete flow successfully (stops immediately)
- `-1` - Error, stop flow as unsuccessful

## FileFlows Built-in Objects

### Variables ([docs](https://fileflows.com/docs/scripting/javascript/flow/variables))

Global map for accessing file info and passing data between nodes. Variables depend on preceding flow nodes.

```javascript
// File properties
Variables.file.FullName; // Current working file path
Variables.file.Name; // Filename with extension (e.g., "MyFile.mkv")
Variables.file.Size; // Current file size in bytes
Variables.file.Orig.FullName; // Original file path
Variables.file.Orig.Size; // Original file size
Variables.file.Orig.FileName; // Original filename
Variables.file.Orig.FileNameNoExtension; // Filename without extension

// Folder properties
Variables.folder.FullName; // Current folder path
Variables.folder.Orig.FullName; // Original folder path

// Video properties (from Video File node, prefix: vi)
Variables.vi?.VideoInfo; // Full VideoInfo object
Variables.video?.Duration; // Video duration in seconds
Variables.video?.Width; // Video width in pixels
Variables.video?.Height; // Video height in pixels
Variables.video?.Resolution; // Computed: 4K/1080p/720p/480p/SD
Variables.video?.HDR; // HDR status

// Custom variables
Variables.MyCustomVar = 'value'; // Set for downstream nodes
Variables['Radarr.Url']; // Access by string key
```

### VideoInfo Object Structure ([docs](https://fileflows.com/docs/plugins/video-nodes/video-file))

```javascript
// VideoInfo class
VideoInfo.FileName; // string
VideoInfo.Bitrate; // number
VideoInfo.VideoStreams; // VideoStream[]
VideoInfo.AudioStreams; // AudioStream[]
VideoInfo.SubtitleStreams; // SubtitleStream[]
VideoInfo.Chapters; // Chapter[]

// VideoStream (extends VideoFileStream)
(VideoStream.Width, Height, FramesPerSecond, Duration); // number
(VideoStream.HDR, DolbyVision); // bool
VideoStream.Bits; // bit depth (0 if undetected)

// AudioStream (extends VideoFileStream)
AudioStream.Language; // string
AudioStream.Channels; // number
AudioStream.SampleRate; // number
AudioStream.Duration; // number

// SubtitleStream (extends VideoFileStream)
SubtitleStream.Language; // string
SubtitleStream.Forced; // bool

// VideoFileStream (base class)
(VideoFileStream.Index, TypeIndex); // number
(VideoFileStream.Title, Codec); // string
VideoFileStream.Bitrate; // number
VideoFileStream.IsImage; // bool
```

### FfmpegBuilderModel ([docs](https://fileflows.com/docs/plugins/video-nodes/ffmpeg-builder/))

For video filter manipulation. Access via `Variables.FfmpegBuilderModel`.

```javascript
const ffmpeg = Variables.FfmpegBuilderModel;
const video = ffmpeg.VideoStreams[0];

// Add filters (forces re-encoding)
video.Filter.Add('hqdn3d=2:2:6:6');
video.Filters.push('scale=1920:1080');

// FfmpegBuilderModel properties
ffmpeg.VideoStreams; // FfmpegVideoStream[]
ffmpeg.AudioStreams; // FfmpegAudioStream[]
ffmpeg.SubtitleStreams; // FfmpegSubtitleStream[]
ffmpeg.Extension; // Output format
ffmpeg.ForceEncode; // bool
ffmpeg.VideoInfo; // Original VideoInfo

// FfmpegVideoStream
video.Filters; // string[] - forces change if set
video.OptionalFilter; // string[] - only if change detected
video.EncodingParameters; // string[]

// FfmpegAudioStream / FfmpegSubtitleStream (stream manipulation)
stream.Deleted; // bool - Set true to remove stream from output
stream.Language; // string - ISO 639-2/B code (e.g., "eng", "fre")
stream.IsDefault; // bool - Mark stream as default
stream.Title; // string - Stream title/description
stream.Index; // number - Overall stream index
stream.TypeIndex; // number - Type-relative index (for -map 0:a:N)
stream.Codec; // string - Codec name
stream.Channels; // number - Audio channels (e.g., 5.1 = 6)
```

When working with `EncodingParameters` and filter injection (e.g. `-filter:v:0`), the FFmpeg Builder docs are the primary reference: [FFmpeg Builder](https://fileflows.com/docs/plugins/video-nodes/ffmpeg-builder/).

### Stream Manipulation Patterns

```javascript
// Remove streams by language
for (let audio of ffmpeg.AudioStreams) {
    if (!LanguageHelper.AreSame(audio.Language, 'eng')) {
        audio.Deleted = true; // Marks for removal
    }
}
ffmpeg.ForceEncode = true; // Required when modifying streams

// Set default track
ffmpeg.AudioStreams[0].IsDefault = true;
```

### Logger

```javascript
Logger.ILog('info message'); // Information
Logger.WLog('warning message'); // Warning
Logger.ELog('error message'); // Error
Logger.DLog('debug message'); // Debug
```

### Flow Object ([docs](https://fileflows.com/docs/scripting/javascript/flow/))

```javascript
// File operations
Flow.TempPath; // Temp directory path
Flow.NewGuid(); // Generate unique ID
Flow.SetWorkingFile(path, dontDelete); // Set current working file
Flow.ResetWorkingFile(); // Revert to original file
Flow.MoveFile(destination); // Move file
Flow.CopyToTemp(filename); // Copy to temp path
Flow.GetDirectorySize(path); // Directory size in bytes

// Tool execution
Flow.GetToolPath('ffmpeg'); // Get configured tool path
Flow.Execute(args); // Execute external command

// Flow reporting (shown in the Processing Runner UI)
// See: https://fileflows.com/docs/scripting/javascript/flow/
Flow.AdditionalInfoRecorder(name, value, steps);

// Properties
(Flow.FileName, Flow.WorkingFile, Flow.WorkingFileName);
(Flow.IsDocker, Flow.IsWindows, Flow.IsLinux, Flow.IsMac);
```

### Flow.Execute ([docs](https://fileflows.com/docs/scripting/javascript/flow/execute))

```javascript
let process = Flow.Execute({
    command: Flow.GetToolPath('ffmpeg'),
    argumentList: ['-i', Variables.file.FullName, '-c:v', 'libx265', output],
    workingDirectory: '/path/to/dir', // optional
    timeout: 3600 // optional, seconds
});

// Result object
process.exitCode; // number
process.standardOutput; // string
process.standardError; // string
process.completed; // bool
```

### HTTP Client (for API calls)

Uses .NET HttpClient. See [Microsoft HttpClient docs](https://learn.microsoft.com/en-us/dotnet/fundamentals/networking/http/httpclient).

```javascript
// GET request
let response = http.GetAsync(url).Result;
let body = response.Content.ReadAsStringAsync().Result;
response.IsSuccessStatusCode; // bool

// POST/PUT with headers
http.DefaultRequestHeaders.Add('X-API-Key', apiKey);
let response = http.PostAsync(endpoint, JsonContent(jsonData)).Result;
http.DefaultRequestHeaders.Remove('X-API-Key');
```

### Other Built-ins

```javascript
Sleep(milliseconds); // Pause execution
MissingVariable('VarName'); // Report missing required variable
LanguageHelper.GetIso1Code('English'); // Convert to ISO 639-1 (2-letter: 'en')
LanguageHelper.GetIso2Code('en'); // Convert to ISO 639-2/B (3-letter: 'eng')
LanguageHelper.AreSame('fre', 'fra'); // Compare languages (handles fre/fra/fr/French)
LanguageHelper.GetEnglishFor('fre'); // Get English name ('French')

// .NET interop
System.IO.Path.GetFileName(path);
System.IO.Path.GetDirectoryName(path);
System.IO.File.Create(path);
System.IO.Directory.GetFiles(path);
new System.IO.FileInfo(path).Directory;
```

## Repository Structure

```
DockerMods/       - Container helper scripts (Docker Mods)
Scripts/          - FileFlows script root (matches community-repository layout)
Scripts/Shared/   - Reusable script libraries (Radarr.js, Sonarr.js)
Scripts/Flow/     - Flow scripts available as nodes
```

### Key Scripts

- `Scripts/Flow/Applications/Radarr/Radarr - Movie Lookup.js` / `Scripts/Flow/Applications/Sonarr/Sonarr - TV Show Lookup.js` - Look up media metadata from \*arr apps
- `Scripts/Flow/Applications/Radarr/Radarr - Refresh.js` / `Scripts/Flow/Applications/Sonarr/Sonarr - Refresh.js` - Notify \*arr apps after processing
- `Scripts/Flow/Video/Video - Cleaning Filters.js` - Adaptive filters: QSV `vpp_qsv=denoise` (kept separate from crop and format conversion) + optional `deinterlace_qsv` (auto-detect via `idet`), plus optional CPU deband/gradfun and opt-in heuristic `mpdecimate` for Animation/Anime (default false; duplicate-frame removal; keeps output CFR via `-fps_mode cfr` + `-r`, adds `setpts` after `mpdecimate` to keep timestamps monotonic) with safe hw-frame bridging (`hwdownload` to `nv12`/`p010le`, optional convert to planar `yuv420p` for 8-bit CPU detours, and (Main10-safe) ensure the CPU detour ends in `p010le` before `hwupload` for QSV encodes); avoids “double `-filter:v:0`” with FFmpeg Builder Video Encode Advanced 10-bit QSV by removing `-pix_fmt p010le` when `vpp_qsv` already outputs `p010le` (prevents Builder injecting a second `scale_qsv=format=p010le` filter); de-dupes existing `-filter:v:0` args and optionally injects a single `-filter:v:0` into `VideoStreams[0].EncodingParameters` when `Variables['CleaningFilters.ForceEncodingParamFilter']` is set; also applies conservative QSV tuning params (lookahead/extbrc/GOP/B-frames/refs) when missing. Year fallback: extracts from filename (`.YYYY.` pattern, e.g., `Movie.1986.BluRay.mkv`) when `Variables.VideoMetadata.Year` is unavailable
- `Scripts/Flow/Video/Video - FFmpeg Builder Executor (Single Filter).js` - Drop-in replacement for the `FFmpeg Builder: Executor` node that merges all upstream video filters (from `Filter`/`Filters`/`OptionalFilter` and any `-vf`/`-filter:v:*` present in `EncodingParameters`) into a single `-filter:v:N` per output stream to avoid FFmpeg only applying the last filter; caps AC3/EAC3 output at 5.1 when upstream audio args request unsupported 7.1/8-channel output; reports UI progress using ffmpeg `-progress pipe:2` output (`out_time_ms`, with `time=` / `Duration:` fallbacks); optionally writes the full ffmpeg command line into the output container `comment` tag for auditing.
- `Scripts/Flow/Video/Video - Auto Quality.js` - VMAF-based automatic quality detection (VMAF preferred; SSIM fallback) using binary search to find the highest compression that meets target quality (content-aware targets). Encodes test samples using the FFmpeg Builder encoder + `EncodingParameters` (e.g. QSV stays QSV; uses `-global_quality:v` for QSV) so results match the final pass, and extracts short video-only samples once to avoid repeatedly seeking the full file. If upstream filters require QSV, it pre-encodes high-quality filtered reference samples once; otherwise it compares against the raw/filtered source in the metric pass. Supports VMAF subsampling via `Variables.AutoQuality_VmafFps`; streams ffmpeg progress to the UI while sampling/metric runs are executing.
- `Scripts/Flow/Video/Video - Auto Tag Missing Language.js` - Detects missing/`und` (or force re-tags via `Variables['AudioLangID.ForceRetag']`) audio track languages using heuristics + offline LID (SpeechBrain; whisper.cpp fallback) and tags tracks via `mkvpropedit` (MKV; sets legacy `language` and modern `language-ietf`/BCP47 when possible) or ffmpeg remux; sample timing can be overridden via `Variables['AudioLangID.SampleStartSeconds']` / `Variables['AudioLangID.SampleDurationSeconds']`, duration fields are parsed from numeric seconds or `TimeSpan`-style strings, auto sampling avoids intros when duration is unknown, and the script updates in-memory `VideoInfo`/`FfmpegBuilderModel` audio `Language` properties so downstream nodes can read the new tags immediately (also stores `Variables['AudioLangID.UpdatedAudioLanguagesByIndex']`).
- `DockerMods/FFmpegDockerMod.sh` - Container helper to install an FFmpeg that supports the filters/encoders required by `Scripts/Flow/Video/Video - Cleaning Filters.js` and `Scripts/Flow/Video/Video - Auto Quality.js` (QSV/VAAPI, OpenCL runtime deps best-effort, and metrics like `libvmaf`/`ssim`). Installs Jellyfin + BtbN builds and sets `/usr/local/bin/ffmpeg` to either the best single build or a small selector wrapper (`FFMPEG_FORCE=jellyfin|btbn`).
- `DockerMods/AudioLangIDDockerMod.sh` - Container helper to install offline audio language detection tools used by `Scripts/Flow/Video/Video - Auto Tag Missing Language.js` (`mkvpropedit`, SpeechBrain LID wrapper, whisper.cpp fallback, and cached models); installs Python deps into a venv under `/opt/fileflows-langid/venv` to avoid PEP 668 pip failures (pins `huggingface_hub` for SpeechBrain compatibility and forces caches under `/opt/fileflows-langid`), includes `sox`/`libsox-fmt-all` so torchaudio backends are available, symlinks wrappers into `/usr/bin` in case `/usr/local/bin` isn’t on `PATH`, and creates an uninstall shim named `"<script> --uninstall"` to work around FileFlows sudo quoting during DockerMod uninstall.
- `Scripts/Flow/Video/Video - Language Based Track Selection.js` - Keeps only audio tracks matching the original language or specified additional languages; keeps unknown-language audio unless an original-language audio track exists; marks non-matching audio tracks with `Deleted=true`; never deletes subtitles (only reorders them using the same language priority rules); also syncs matching `VideoInfo` audio/subtitle arrays after reordering so downstream metadata readers see the output order; stores selection metadata in `Variables['TrackSelection.*']` for downstream scripts. Requires Movie/TV Show Lookup to run first for `Variables.OriginalLanguage`.
- `Scripts/Flow/Video/Video - Audio Format Converter.js` - Converts remaining (non-deleted) audio tracks to a target codec (eg `eac3`) with per-channel bitrate caps and an optional max sample-rate. Intended between Track Selection and the FFmpeg Builder Executor.
- `Scripts/Flow/Video/*.js` - Bitrate (MiB/hour) and resolution detection utilities

## Integration Pattern

Scripts follow this workflow:

1. **Search script** (`*search.js`) looks up media in Radarr/Sonarr via API, stores in `Variables.VideoMetadata`, `Variables.MovieInfo`/`Variables.TVShowInfo`
2. **Processing** happens (video conversion with FFmpeg Builder)
3. **Refresh script** (`*Refresh.js`) notifies Radarr/Sonarr to rescan using stored IDs

Required variables: `Variables['Radarr.Url']`, `Variables['Radarr.ApiKey']`, `Variables['Sonarr.Url']`, `Variables['Sonarr.ApiKey']`

## Quality search checks

- QSV denoise must use the source format. Keep NV12 to P010 conversion in a separate `scale_qsv` pass. Test both 8-bit SDR and 10-bit HDR sources.
- Adaptive size retries must use the original video and measured candidates. Keep the high-quality filtered reference separate from candidate inputs. Check actual size before setting the working file; retain the original when the permitted quality floor cannot fit.
- Keep sample and final encoder options equal. Do not change tested encoder settings after a quality search.
- Run `node --test Tests/quality.test.mjs` after changes to filter merging or quality selection. Use real clips to check compression, frame detail, and speed. Use `Tools/denoise_detail.py` to compare decoded brightness and color detail.
- Scope automatic hardware decoding to source tracks and input files. Copy unchanged video tracks. Use `Tools/qsv_multistream_check.py` for 8-bit and 10-bit QSV/CPU checks.

## Documentation Links

### Official Documentation

- [FileFlows Main Site](https://fileflows.com/)
- [Scripting Overview](https://fileflows.com/docs/scripting/)
- [Flow Scripts](https://fileflows.com/docs/scripting/javascript/flow-scripts/)
- [Variables](https://fileflows.com/docs/scripting/javascript/flow/variables)
- [Flow Object](https://fileflows.com/docs/scripting/javascript/flow/) - Flow API and `AdditionalInfoRecorder(...)` for flow reporting (progress/info to the Processing Runner UI)
- [Flow.Execute](https://fileflows.com/docs/scripting/javascript/flow/execute)
- [Function Examples](https://fileflows.com/docs/scripting/javascript/function-examples)
- [Video File Node](https://fileflows.com/docs/plugins/video-nodes/video-file)
- [FFmpeg Builder](https://fileflows.com/docs/plugins/video-nodes/ffmpeg-builder/)
- [Function Node](https://docs.fileflows.com/plugins/basic-nodes/function)
- [Variables Guide](https://docs.fileflows.com/guides/variables)

### Repositories

- [FileFlows Source Code](https://github.com/revenz/FileFlows)
- [Community Script Repository](https://github.com/fileflows/community-repository)
- [Shared Scripts Examples](https://github.com/fileflows/community-repository/tree/main/Scripts/Shared)

### API References

- [Radarr API v3](https://radarr.video/docs/api/)
- [Sonarr API v3](https://sonarr.tv/docs/api/)

## FileFlows operations

- Use `python3 Tools/fileflows.py` for script uploads, flow backups, selected reprocessing, status, and logs. Read the FileFlows Tools section in README first.
- Supply `--host SSH_HOST` before the command. There is no default SSH host.
- Run adaptive encoding and Safe Replace Original only on agents with direct access to the same original file. Check the library filters on each agent.
- Use `diagnose` for retained failure logs and `media-check` for source decode tests. Compare FFmpeg builds and decoder thread counts before attributing diagnostics to file damage.
- Read all `idet` summaries: FFmpeg can print an empty summary before the populated result. Keep field flags equal in samples and final encodes.
- Use an extract test flow that keeps original media before reprocessing library files. `Tools/qsv_benchmark.py` supplies reusable QSV extract tests and quality measurements.
- Run the Python tool tests with `python3 -m unittest discover -s Tests -p 'test_*.py'`.
- Use `docker-logs` for container startup logs and `upload-mod --uid UID` for custom DockerMod changes. Check active jobs first; saves can update agent configuration.
- Keep Python dependency constraints equal across installer steps. Build Whisper with a fresh CMake cache and the exact `whisper-cli` target; check the binary before replacement.

For size-limited conversion, a retained original is a failure. SizePriority may reduce quality below the preferred VMAF floor. Rebuild filtered references and clear measurements when QSV denoise changes. Two GPU denoise passes still feed one original-source encode.

Use Video - Safe Replace Original after the final size check. Keep recovery outside runner cleanup. Test copy, checksum, read-only rename, and cleanup failures before replacement changes. Use `replacement-check` to inspect the original, encoded output, and recovery records.
