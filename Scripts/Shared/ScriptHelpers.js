/**
 * @name ScriptHelpers
 * @uid F17EAED8-5E6F-43A8-88A5-416A2BEB7482
 * @description Common utility functions for FileFlows scripts
 * @author Vincent Courcelle
 * @revision 4
 * @minimumVersion 1.0.0.0
 */

export class ScriptHelpers {
    /**
     * Converts a value to an enumerable array (handling .NET generic lists/enumerables and JS arrays/values)
     * @param {any} value The value to convert
     * @param {int} maxItems Maximum items to return
     * @returns {Array} Javascript Array
     */
    toEnumerableArray(value, maxItems) {
        if (!value) return [];
        if (Array.isArray(value)) return value;
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return [value];

        const limit = maxItems || 500;

        // .NET IEnumerable via GetEnumerator()
        try {
            if (typeof value.GetEnumerator === 'function') {
                const result = [];
                const enumerator = value.GetEnumerator();
                let count = 0;
                while (enumerator.MoveNext() && count < limit) {
                    result.push(enumerator.Current);
                    count++;
                }
                return result;
            }
        } catch (err) {}

        // .NET List<T> style (Count + indexer)
        try {
            if (typeof value.Count === 'number') {
                const result = [];
                const count = Math.min(value.Count, limit);
                for (let i = 0; i < count; i++) {
                    // Jint typically supports indexer access via [i]
                    result.push(value[i]);
                }
                return result;
            }
        } catch (err) {}

        return [value];
    }

    /** Resolve the runner's original file variables without using a working output. */
    originalSourcePath(flatPath, file) {
        return String(flatPath || (file && file.Orig && file.Orig.FullName) || '');
    }

    /** Read a source stamp for original-only encoding and replacement checks. */
    fileStamp(path) {
        const file = new System.IO.FileInfo(String(path));
        if (!file.Exists || !(file.Length > 0)) throw new Error('Source file is missing or empty');
        return JSON.stringify({ bytes: Number(file.Length), modified: String(file.LastWriteTimeUtc.Ticks) });
    }

    /**
     * Safely converts a value to a string, handling nulls and JSON objects
     * @param {any} token The value to convert
     * @returns {string} String representation
     */
    safeString(token) {
        if (token === null || token === undefined) return '';
        if (typeof token === 'string' || typeof token === 'number' || typeof token === 'boolean') return String(token);
        try {
            const json = JSON.stringify(token);
            if (json && json !== '{}' && json !== '[]') return json;
        } catch (err) {}
        return String(token);
    }

    /**
     * Parses a duration string or number into seconds
     * @param {any} value Duration value (number, string, "HH:MM:SS", .NET TimeSpan)
     * @returns {number} Seconds
     */
    parseDurationSeconds(value) {
        if (value === null || value === undefined) return 0;
        if (typeof value === 'number') return isFinite(value) && value > 0 ? value : 0;

        let s = '';
        if (typeof value === 'string') {
            s = value;
        } else {
            try {
                s = String(value);
            } catch (err) {
                s = this.safeString(value);
            }
        }
        s = (s || '').trim();
        if (!s) return 0;

        // Strip quotes
        if ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'")) {
            s = s.substring(1, s.length - 1).trim();
        }

        // Plain number
        if (/^\d+(\.\d+)?$/.test(s)) {
            const n = parseFloat(s);
            return isFinite(n) && n > 0 ? n : 0;
        }

        function toInt(v) {
            return parseInt(v, 10) || 0;
        }

        // .NET TimeSpan: "d.hh:mm:ss.fffffff"
        let m = s.match(/^(\d+)\.(\d+):(\d{2}):(\d{2})(\.\d+)?$/);
        if (m) {
            const days = toInt(m[1]);
            const hours = toInt(m[2]);
            const minutes = toInt(m[3]);
            const seconds = toInt(m[4]);
            const frac = m[5] ? parseFloat(m[5]) : 0;
            return Math.max(0, days * 86400 + hours * 3600 + minutes * 60 + seconds + (isFinite(frac) ? frac : 0));
        }

        // "hh:mm:ss"
        m = s.match(/^(\d+):(\d{2}):(\d{2})(\.\d+)?$/);
        if (m) {
            const hours = toInt(m[1]);
            const minutes = toInt(m[2]);
            const seconds = toInt(m[3]);
            const frac = m[4] ? parseFloat(m[4]) : 0;
            return Math.max(0, hours * 3600 + minutes * 60 + seconds + (isFinite(frac) ? frac : 0));
        }

        // "mm:ss"
        m = s.match(/^(\d+):(\d{2})(\.\d+)?$/);
        if (m) {
            const minutes = toInt(m[1]);
            const seconds = toInt(m[2]);
            const frac = m[3] ? parseFloat(m[3]) : 0;
            return Math.max(0, minutes * 60 + seconds + (isFinite(frac) ? frac : 0));
        }

        const n = parseFloat(s);
        return isFinite(n) && n > 0 ? n : 0;
    }

    /**
     * Formats seconds into HH:MM:SS
     * @param {number} seconds
     * @returns {string} HH:MM:SS
     */
    secondsToClock(seconds) {
        const s0 = parseFloat(seconds || 0);
        if (isNaN(s0) || s0 <= 0) return '00:00:00';
        const total = Math.floor(s0);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = Math.floor(total % 60);

        const pad = function (n) {
            return n < 10 ? '0' + n : '' + n;
        };
        return pad(h) + ':' + pad(m) + ':' + pad(s);
    }

    /**
     * Checks if a value is "truthy" (true, 'true', 1, '1', 'yes', 'on')
     * @param {any} value
     * @returns {boolean}
     */
    truthy(value) {
        if (value === true || value === 1) return true;
        const s = String(value || '')
            .trim()
            .toLowerCase();
        return s === 'true' || s === '1' || s === 'yes' || s === 'on';
    }

    /**
     * Clamps a number between min and max
     * @param {any} value Input value
     * @param {number} min Minimum
     * @param {number} max Maximum
     * @returns {number}
     */
    clampNumber(value, min, max) {
        const n = parseFloat(value);
        if (isNaN(n)) return min;
        if (n < min) return min;
        if (n > max) return max;
        return n;
    }

    /**
     * Executes a command with arguments and timeout
     * @param {string} command Command to run
     * @param {Array} args Arguments list
     * @param {number} timeoutSeconds Timeout in seconds
     * @returns {Object} Result object { exitCode, standardOutput, standardError, completed }
     */
    runProcess(command, args, timeoutSeconds) {
        try {
            return Flow.Execute({
                command: command,
                argumentList: args || [],
                timeout: timeoutSeconds || 60
            });
        } catch (err) {
            return {
                exitCode: -1,
                standardOutput: '',
                standardError: String(err),
                completed: false
            };
        }
    }

    /**
     * Gets the resolution category of a video
     * @param {number} width
     * @param {number} height
     * @returns {string} '4K', '1080p', '720p', 'SD'
     */
    getResolution(width, height) {
        if (!width || !height) return 'SD';
        if (width >= 2500 || height >= 2000) return '4K';
        if (width >= 1700 || height >= 1000) return '1080p';
        if (width >= 1000 || height >= 700) return '720p';
        return 'SD';
    }

    /**
     * Converts bytes to Gigabytes
     * @param {number} bytes
     * @returns {number} GB
     */
    bytesToGb(bytes) {
        return Math.round(((bytes || 0) / 1024 / 1024 / 1024) * 100) / 100;
    }

    /**
     * Calculates MiB per hour
     * @param {number} fileSize bytes
     * @param {number} duration seconds
     * @returns {number} MiB/hour
     */
    calculateMiBPerHour(fileSize, duration) {
        if (!duration) return 0;
        return ((fileSize / duration) * 3600) / 1024 / 1024;
    }

    /**
     * Normalizes a language code to ISO 639-2/B (3-letter)
     * @param {string} lang
     * @returns {string} 3-letter code
     */
    normalizeToIso2(lang) {
        if (!lang) return '';
        const normalized = LanguageHelper.GetIso2Code(lang);
        return (normalized || lang).toLowerCase();
    }

    /**
     * Checks if two language codes match
     * @param {string} lang1
     * @param {string} lang2
     * @returns {boolean}
     */
    languagesMatch(lang1, lang2) {
        if (!lang1 || !lang2) return false;
        try {
            return LanguageHelper.AreSame(lang1, lang2) === true;
        } catch (err) {
            const iso2_1 = this.normalizeToIso2(lang1);
            const iso2_2 = this.normalizeToIso2(lang2);
            return iso2_1 === iso2_2;
        }
    }

    /**
     * Joins a list of tokens into a single string
     * @param {any} value
     * @returns {string}
     */
    asJoinedString(value) {
        if (!value) return '';
        const tokens = this.toEnumerableArray(value, 1000)
            .map((x) => this.safeString(x))
            .filter((x) => x);
        return tokens.join(' ');
    }

    /**
     * Adds an item to a list (JS array or .NET List)
     * @param {any} list
     * @param {any} item
     * @returns {boolean} Success
     */
    listAdd(list, item) {
        if (!list) return false;
        if (Array.isArray(list)) {
            list.push(item);
            return true;
        }
        try {
            if (typeof list.Add === 'function') {
                list.Add(item);
                return true;
            }
        } catch (err) {}
        return false;
    }

    /**
     * Adds an item to a list only if it doesn't already exist
     * @param {any} list
     * @param {any} item
     * @returns {boolean} Success
     */
    listAddUnique(list, item) {
        if (!list) return false;
        try {
            const existing = this.toEnumerableArray(list, 2000).map((x) => this.safeString(x));
            if (existing.indexOf(this.safeString(item)) >= 0) return true;
        } catch (err) {}
        return this.listAdd(list, item);
    }

    /**
     * Gets the count of items in a list
     * @param {any} list
     * @returns {number|null} Count or null if not a list
     */
    listCount(list) {
        if (!list) return null;
        if (Array.isArray(list)) return list.length;
        try {
            if (typeof list.Count === 'number') return list.Count;
        } catch (err) {}
        return null;
    }

    /**
     * Removes an item at a specific index from a list
     * @param {any} list
     * @param {number} index
     * @returns {boolean} Success
     */
    listRemoveAt(list, index) {
        if (!list) return false;
        try {
            if (Array.isArray(list)) {
                list.splice(index, 1);
                return true;
            }
        } catch (err) {}
        try {
            if (typeof list.RemoveAt === 'function') {
                list.RemoveAt(index);
                return true;
            }
        } catch (err) {}
        return false;
    }

    /**
     * Tries to reorder a .NET list or JS array
     * @param {any} list
     * @param {Array} orderedItems
     * @returns {boolean} Success
     */
    listReorder(list, orderedItems) {
        if (!list || !orderedItems) return false;
        try {
            if (Array.isArray(list)) {
                list.length = 0;
                for (let i = 0; i < orderedItems.length; i++) list.push(orderedItems[i]);
                return true;
            }
            if (typeof list.Clear === 'function' && typeof list.Add === 'function') {
                list.Clear();
                for (let i = 0; i < orderedItems.length; i++) list.Add(orderedItems[i]);
                return true;
            }
        } catch (err) {
            Logger.WLog(`Failed to reorder list: ${err}`);
        }
        return false;
    }

    /**
     * Checks if a list contains an argument matching a predicate

     * @param {any} list
     * @param {Function} predicate (token, index) => bool
     * @returns {boolean}
     */
    hasArg(list, predicate) {
        const count = this.listCount(list);
        if (count === null) return false;
        for (let i = 0; i < count; i++) {
            const t = String(this.safeString(list[i]) || '').trim();
            if (predicate(t, i)) return true;
        }
        return false;
    }

    /**
     * Ensures a flag and its value are present in an argument list
     * @param {any} list
     * @param {string} flag
     * @param {string} value
     * @param {Function} predicate Optional predicate to find the flag
     * @returns {boolean} True if added
     */
    ensureArgWithValue(list, flag, value, predicate) {
        if (this.listCount(list) === null) return false;
        const pred = predicate || ((t) => t === flag);
        if (this.hasArg(list, pred)) return false;
        this.listAdd(list, flag);
        this.listAdd(list, value);
        return true;
    }

    /**
     * Removes all instances of a flag and its subsequent value from a list
     * @param {any} list
     * @param {Function} predicate (token, index) => bool
     * @returns {Object} { removed: bool, removedCount: number }
     */
    removeArgWithValue(list, predicate) {
        const count0 = this.listCount(list);
        if (count0 === null) return { removed: false, removedCount: 0 };
        let removedCount = 0;
        let i = 0;
        while (i < this.listCount(list)) {
            const t = String(this.safeString(list[i]) || '').trim();
            if (!predicate(t, i)) {
                i++;
                continue;
            }
            if (i < this.listCount(list) - 1) {
                if (this.listRemoveAt(list, i + 1)) removedCount++;
            }
            if (this.listRemoveAt(list, i)) removedCount++;
            continue;
        }
        return { removed: removedCount > 0, removedCount };
    }

    /**
     * Extracts a year (1900-2099) from a filename pattern like .YYYY.
     * @param {string} filePath
     * @returns {number|null} Year
     */
    extractYearFromFilename(filePath) {
        if (!filePath) return null;
        const filename = String(filePath).split('/').pop().split('\\').pop();
        if (!filename) return null;

        const match = filename.match(/\.(19\d{2}|20\d{2})\./);
        if (match) {
            const year = parseInt(match[1], 10);
            const currentYear = new Date().getFullYear();
            if (year >= 1900 && year <= currentYear + 1) {
                return year;
            }
        }
        return null;
    }

    /**
     * Detects hardware encoder type from video stream parameters
     * @param {Object} videoStream
     * @returns {string|null} 'qsv', 'vaapi', 'nvenc', 'amf' or null
     */
    detectHardwareEncoder(videoStream) {
        const signature = [
            this.asJoinedString(videoStream.EncodingParameters),
            this.asJoinedString(videoStream.AdditionalParameters),
            this.asJoinedString(videoStream.Codec)
        ]
            .join(' ')
            .toLowerCase();

        if (signature.indexOf('_qsv') >= 0 || signature.indexOf(' qsv') >= 0) return 'qsv';
        if (signature.indexOf('_vaapi') >= 0 || signature.indexOf(' vaapi') >= 0) return 'vaapi';
        if (signature.indexOf('_nvenc') >= 0 || signature.indexOf(' nvenc') >= 0) return 'nvenc';
        if (signature.indexOf('_amf') >= 0 || signature.indexOf(' amf') >= 0) return 'amf';
        return null;
    }

    /**
     * Detects target output bit depth (8 or 10) from stream parameters
     * @param {Object} videoStream
     * @returns {number} 8 or 10
     */
    detectTargetBitDepth(videoStream) {
        const signature = [
            this.asJoinedString(videoStream.EncodingParameters),
            this.asJoinedString(videoStream.AdditionalParameters),
            this.asJoinedString(videoStream.Filters),
            this.asJoinedString(videoStream.OptionalFilter),
            this.asJoinedString(videoStream.Filter),
            this.safeString(videoStream.Codec)
        ]
            .join(' ')
            .toLowerCase();

        if (
            signature.indexOf('p010') >= 0 ||
            signature.indexOf('format=p010le') >= 0 ||
            signature.indexOf('main10') >= 0 ||
            signature.indexOf('10bit') >= 0 ||
            signature.indexOf('10-bit') >= 0 ||
            signature.indexOf('yuv420p10') >= 0
        ) {
            return 10;
        }
        return 8;
    }

    /**
     * Gets the most reliable video information available from global variables
     * @returns {Object} { width, height, duration }
     */
    getVideoMetadata() {
        const videoVar = Variables['video'] || {};
        const viVar = Variables.vi || {};
        const ffmpegModel = Variables.FfmpegBuilderModel || {};
        const videoInfo = viVar.VideoInfo || Variables['vi.VideoInfo'] || ffmpegModel.VideoInfo || {};
        const videoStreams = this.toEnumerableArray(videoInfo.VideoStreams, 10);
        const vs0 = videoStreams.length > 0 ? videoStreams[0] : {};

        const width = parseInt(videoVar.Width || vs0.Width || Variables['video.Width'] || Variables['vi.Width'] || 0);
        const height = parseInt(
            videoVar.Height || vs0.Height || Variables['video.Height'] || Variables['vi.Height'] || 0
        );

        let duration =
            videoVar.Duration ||
            viVar.Duration ||
            videoInfo.Duration ||
            vs0.Duration ||
            Variables['video.Duration'] ||
            Variables['vi.Duration'] ||
            Variables['vi.VideoInfo.Duration'] ||
            0;

        if (duration && typeof duration !== 'number') {
            const originalDuration = duration;
            duration = this.parseDurationSeconds(duration);
            Logger.DLog(`Parsed duration '${originalDuration}' to ${duration} seconds`);
        }

        if (!duration || duration <= 0) {
            Logger.WLog(
                `getVideoMetadata: No duration found. Sources: videoVar.Duration=${videoVar.Duration}, viVar.Duration=${viVar.Duration}, videoInfo.Duration=${videoInfo.Duration}, vs0.Duration=${vs0.Duration}, Variables['video.Duration']=${Variables['video.Duration']}, Variables['vi.Duration']=${Variables['vi.Duration']}`
            );
        }

        return {
            width: width > 0 ? width : 0,
            height: height > 0 ? height : 0,
            duration: duration > 0 ? parseFloat(duration) : 0
        };
    }

    /**
     * Quotes a process argument if it contains spaces or quotes
     * @param {string} arg
     * @returns {string} Quoted argument
     */
    quoteProcessArg(arg) {
        const s = String(arg === undefined || arg === null ? '' : arg);
        if (
            s.indexOf(' ') === -1 &&
            s.indexOf('\t') === -1 &&
            s.indexOf('\r') === -1 &&
            s.indexOf('\n') === -1 &&
            s.indexOf('"') === -1
        )
            return s;
        return '"' + s.replace(/"/g, '\\"') + '"';
    }

    /**
     * Creates a progress handler for FFmpeg execution
     * @param {number} durationSeconds Total duration
     * @param {number} progressBase Base percentage (0-100)
     * @param {number} progressSpan Span percentage (0-100)
     * @returns {Object} { handleLine, complete }
     */
    createFfmpegProgressHandler(durationSeconds, progressBase, progressSpan) {
        let duration = parseFloat(durationSeconds || 0);
        const base = parseFloat(progressBase || 0);
        const span = parseFloat(progressSpan || 100);

        let lastPercent = -1;
        let lastUpdateMs = 0;

        const updatePercent = (percent, force) => {
            const p = this.clampNumber(percent, 0, 100);
            const now = Date.now();
            const shouldUpdate = force || (p !== lastPercent && now - lastUpdateMs >= 750);
            if (!shouldUpdate) return;
            lastPercent = p;
            lastUpdateMs = now;

            const mapped = this.clampNumber(base + span * (p / 100.0), 0, 100);
            try {
                if (typeof Flow.PartPercentageUpdate === 'function') {
                    Flow.PartPercentageUpdate(mapped);
                }
            } catch (err) {}
        };

        const tryUpdateFromSeconds = (seconds) => {
            if (!duration || duration <= 0) return;
            if (seconds === null || seconds === undefined) return;
            const s = parseFloat(seconds);
            if (isNaN(s) || s < 0) return;
            updatePercent((100.0 / duration) * s, false);
        };

        const maybeSetDurationFromLine = (line) => {
            if (duration && duration > 0) return;
            const m = String(line || '').match(/Duration:\s*([0-9:.]+)/i);
            if (!m) return;
            const d = this.parseDurationSeconds(m[1]);
            if (d > 0) duration = d;
        };

        const handleLine = (line) => {
            const s = String(line || '');
            if (!s) return;

            maybeSetDurationFromLine(s);

            // -progress style output: out_time_ms=12345678
            let m = s.match(/out_time_ms=([0-9]+)/i);
            if (m) {
                const ms = parseInt(m[1], 10);
                if (!isNaN(ms) && ms >= 0) tryUpdateFromSeconds(ms / 1000000.0);
                return;
            }

            // -stats style output: time=00:00:12.34
            m = s.match(/time=([.:0-9]+)/i);
            if (m) {
                tryUpdateFromSeconds(this.parseDurationSeconds(m[1]));
                return;
            }

            if (s.indexOf('progress=end') >= 0) updatePercent(100, true);
        };

        const complete = () => {
            updatePercent(100, true);
        };

        return { handleLine, complete };
    }

    /**
     * Executes FFmpeg with progress tracking
     * @param {string} command FFmpeg path
     * @param {Array} argumentList Arguments
     * @param {number} timeoutSeconds Timeout
     * @param {number} durationSeconds Duration for progress calculation
     * @param {number} progressBase Base progress
     * @param {number} progressSpan Progress span
     * @returns {Object} Flow.Execute result
     */
    executeFfmpegWithProgress(command, argumentList, timeoutSeconds, durationSeconds, progressBase, progressSpan) {
        let executeArgs = null;
        try {
            executeArgs = new ExecuteArgs();
        } catch (err) {
            executeArgs = null;
        }

        const handler = this.createFfmpegProgressHandler(durationSeconds, progressBase, progressSpan);

        let collected = '';
        const maxCollected = 250000;
        const capture = (line) => {
            if (!line) return;
            if (collected.length >= maxCollected) return;
            const s = String(line);
            collected += s + '\n';
            if (collected.length > maxCollected) collected = collected.substring(0, maxCollected);
        };

        if (executeArgs) {
            executeArgs.command = command;
            executeArgs.argumentList = argumentList;
            try {
                if (timeoutSeconds > 0) executeArgs.timeout = timeoutSeconds;
            } catch (err) {}
            try {
                if (timeoutSeconds > 0) executeArgs.Timeout = timeoutSeconds;
            } catch (err) {}
            try {
                if (timeoutSeconds > 0) executeArgs.TimeoutSeconds = timeoutSeconds;
            } catch (err) {}

            try {
                executeArgs.add_Error((line) => {
                    handler.handleLine(line);
                    capture(line);
                });
            } catch (err) {}
            try {
                executeArgs.add_Output((line) => {
                    handler.handleLine(line);
                    capture(line);
                });
            } catch (err) {}

            const r = Flow.Execute(executeArgs);
            if (r && r.exitCode === 0) handler.complete();

            if (r && !r.output && collected) {
                try {
                    r.output = collected;
                } catch (err) {}
            }
            return r;
        }

        return Flow.Execute({ command: command, argumentList: argumentList, timeout: timeoutSeconds });
    }

    /**
     * Executes a process silently (no UI logs)
     * @param {string} command Command path
     * @param {Array} argumentList Arguments
     * @param {number} timeoutSeconds Timeout
     * @param {string} workingDirectory Working directory
     * @returns {Object} { exitCode, standardOutput, standardError, completed }
     */
    executeSilently(command, argumentList, timeoutSeconds, workingDirectory) {
        try {
            let psi;
            try {
                psi = new System.Diagnostics.ProcessStartInfo();
            } catch (err) {
                // Fallback to Flow.Execute if ProcessStartInfo is not available
                const r = Flow.Execute({
                    command: command,
                    argumentList: argumentList,
                    timeout: timeoutSeconds || 60,
                    workingDirectory: workingDirectory,
                    silent: true
                });
                return {
                    exitCode: r.exitCode,
                    standardOutput: r.standardOutput || '',
                    standardError: r.standardError || '',
                    completed: r.completed
                };
            }

            psi.FileName = String(command);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            if (workingDirectory) psi.WorkingDirectory = String(workingDirectory);

            let usedArgumentList = false;
            try {
                if (psi.ArgumentList) {
                    for (let i = 0; i < argumentList.length; i++) {
                        psi.ArgumentList.Add(String(argumentList[i]));
                    }
                    usedArgumentList = true;
                }
            } catch (e) {}

            if (!usedArgumentList) {
                psi.Arguments = (argumentList || []).map((a) => this.quoteProcessArg(a)).join(' ');
            }

            const process = new System.Diagnostics.Process();
            process.StartInfo = psi;

            const started = process.Start();
            if (!started) {
                return {
                    exitCode: -1,
                    standardOutput: '',
                    standardError: 'Failed to start process',
                    completed: false
                };
            }

            const timeoutMs = timeoutSeconds && timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0;
            if (timeoutMs > 0) {
                const exited = process.WaitForExit(timeoutMs);
                if (!exited) {
                    try {
                        process.Kill(true);
                    } catch (e) {
                        try {
                            process.Kill();
                        } catch (e2) {}
                    }
                    return { exitCode: -1, standardOutput: '', standardError: 'Process timed out', completed: false };
                }
            } else {
                process.WaitForExit();
            }

            const stdout = process.StandardOutput.ReadToEnd() || '';
            const stderr = process.StandardError.ReadToEnd() || '';
            return { exitCode: process.ExitCode, standardOutput: stdout, standardError: stderr, completed: true };
        } catch (err) {
            return {
                exitCode: -1,
                standardOutput: '',
                standardError: String(err),
                completed: false
            };
        }
    }

    sortNumbersAscending(arr) {
        if (!arr || arr.length <= 1) return arr || [];
        // Simple in-place sort to avoid callback-based Array.sort for maximum Jint compatibility
        for (let i = 0; i < arr.length - 1; i++) {
            for (let j = 0; j < arr.length - 1 - i; j++) {
                const a = arr[j];
                const b = arr[j + 1];
                if (a > b) {
                    arr[j] = b;
                    arr[j + 1] = a;
                }
            }
        }
        return arr;
    }

    medianNumber(values) {
        if (!values || values.length === 0) return null;
        const arr = [];
        for (let i = 0; i < values.length; i++) {
            const n = parseFloat(values[i]);
            if (!isNaN(n)) arr.push(n);
        }
        if (arr.length === 0) return null;
        this.sortNumbersAscending(arr);
        const mid = Math.floor(arr.length / 2);
        if (arr.length % 2 === 1) return arr[mid];
        return (arr[mid - 1] + arr[mid]) / 2;
    }

    meanNumber(values, startIndex) {
        if (!values || values.length === 0) return null;
        const start = startIndex && startIndex > 0 ? startIndex : 0;
        let sum = 0;
        let count = 0;
        for (let i = start; i < values.length; i++) {
            const n = parseFloat(values[i]);
            if (isNaN(n)) continue;
            sum += n;
            count++;
        }
        if (count === 0) return null;
        return sum / count;
    }

    /**
     * Probes a simple temporal-difference based "noise/grain score" for a video using FFmpeg.
     * This is a heuristic score: fast motion and heavy scene changes can inflate it, so it should
     * generally be used as a bounded adjustment (not a full replacement) for denoise decisions.
     *
     * @param {string} ffmpegPath FFmpeg executable path
     * @param {string} inputFile Input file path
     * @param {number} durationSeconds Duration (optional)
     * @param {Object} options { framesPerSample, timeoutSeconds, offsetsSeconds }
     * @returns {Object} { ok, score, reason, samples, offsets, perOffsetMeans, perOffsetCounts }
     */
    probeTemporalNoiseScore(ffmpegPath, inputFile, durationSeconds, options) {
        const ff = String(ffmpegPath || '').trim();
        const file = String(inputFile || '').trim();
        if (!ff || !file) return { ok: false, score: null, reason: 'missing-ffmpeg-or-file' };

        const opts = options || {};
        const framesPerSample = parseInt(opts.framesPerSample, 10) || 180;
        const timeoutSeconds = parseInt(opts.timeoutSeconds, 10) || 300;

        const offsets = [];
        const providedOffsets = opts.offsetsSeconds;
        if (providedOffsets && Array.isArray(providedOffsets) && providedOffsets.length) {
            for (let i = 0; i < providedOffsets.length; i++) {
                const v = parseInt(providedOffsets[i], 10);
                if (!isNaN(v) && v >= 0) offsets.push(v);
            }
        } else if (durationSeconds && durationSeconds > 0) {
            const d = Math.floor(durationSeconds);
            const clampOffset = function (v) {
                if (v < 0) return 0;
                // Keep within duration when possible (avoid seeking past EOF)
                if (d > 10 && v > d - 5) return Math.max(0, d - 5);
                return v;
            };
            offsets.push(clampOffset(60));
            offsets.push(clampOffset(Math.max(60, Math.floor(d * 0.35))));
            offsets.push(clampOffset(Math.max(60, Math.floor(d * 0.7))));
        } else {
            offsets.push(60);
            offsets.push(300);
            offsets.push(600);
        }

        // De-dupe offsets
        const seen = {};
        const uniqueOffsets = [];
        for (let i = 0; i < offsets.length; i++) {
            const k = String(offsets[i]);
            if (seen[k]) continue;
            seen[k] = true;
            uniqueOffsets.push(offsets[i]);
        }

        const vf = 'format=gray,boxblur=2:1,tblend=all_mode=difference,signalstats,metadata=print';
        const yavgRe = /lavfi\.signalstats\.YAVG=([0-9.]+)/g;

        const perOffsetMeans = [];
        const perOffsetCounts = [];
        const perOffsetRawMeans = [];

        for (let i = 0; i < uniqueOffsets.length; i++) {
            const ss = uniqueOffsets[i];
            const result = this.executeSilently(
                ff,
                [
                    '-hide_banner',
                    '-nostats',
                    '-ss',
                    String(ss),
                    '-i',
                    file,
                    '-an',
                    '-sn',
                    '-dn',
                    '-vf',
                    vf,
                    '-frames:v',
                    String(framesPerSample),
                    '-f',
                    'null',
                    '-'
                ],
                timeoutSeconds
            );

            const output =
                (result && result.standardError ? result.standardError : '') +
                '\n' +
                (result && result.standardOutput ? result.standardOutput : '');

            const values = [];
            let m;
            while ((m = yavgRe.exec(output)) !== null) {
                const n = parseFloat(m[1]);
                if (!isNaN(n)) values.push(n);
            }

            perOffsetCounts.push(values.length);
            if (values.length < 10) {
                Logger.WLog(
                    `Noise probe failed at offset ${ss}s: found ${values.length} samples (needed 10). ExitCode: ${
                        result ? result.exitCode : 'null'
                    }`
                );
                if (output && output.length > 0) {
                    Logger.DLog(`Noise probe output (first 1000 chars): ${output.substring(0, 1000)}`);
                }
                perOffsetMeans.push(null);
                continue;
            }

            // Ignore the first few frames (warm-up / initial difference state)
            const mean = this.meanNumber(values, 6);
            perOffsetMeans.push(mean);
            perOffsetRawMeans.push(mean);
        }

        const validMeans = [];
        for (let i = 0; i < perOffsetMeans.length; i++) {
            const v = perOffsetMeans[i];
            if (v === null || v === undefined) continue;
            if (isNaN(v)) continue;
            validMeans.push(v);
        }
        if (validMeans.length === 0) {
            return {
                ok: false,
                score: null,
                reason: 'no-samples',
                samples: [],
                offsets: uniqueOffsets,
                perOffsetMeans: perOffsetMeans,
                perOffsetCounts: perOffsetCounts
            };
        }

        const score = this.medianNumber(validMeans);
        return {
            ok: true,
            score: score,
            reason: 'ok',
            samples: validMeans,
            offsets: uniqueOffsets,
            perOffsetMeans: perOffsetMeans,
            perOffsetCounts: perOffsetCounts
        };
    }

    /**
     * Probes video duration using FFmpeg
     * @param {string} ffmpegPath FFmpeg executable path
     * @param {string} inputFile Input file path
     * @returns {number} Duration in seconds
     */
    probeDurationSeconds(ffmpegPath, inputFile) {
        const file = String(inputFile || '').trim();
        if (!file) return 0;

        const result = this.executeSilently(ffmpegPath, ['-hide_banner', '-i', file], 15);

        const text = (result.standardError || '') + '\n' + (result.standardOutput || '');
        const m = String(text || '').match(/Duration:\s*([0-9:.]+)/i);
        if (!m) return 0;
        const d = this.parseDurationSeconds(m[1]);
        return d > 0 ? d : 0;
    }

    // =========================================================================
    // LANGUAGE NORMALIZATION HELPERS
    // =========================================================================

    /**
     * Normalize any language code/name to ISO-639-2/B (3-letter bibliographic code)
     * @param {string} codeOrName - Language code or name (e.g., "en", "eng", "English", "fra")
     * @returns {string} ISO-639-2/B code (e.g., "eng", "fre") or empty string if unknown
     */
    normalizeLangToIso6392b(codeOrName) {
        var raw = this.safeString(codeOrName).trim().toLowerCase();
        if (!raw) return '';
        if (raw === 'und' || raw === 'unknown' || raw === 'none' || raw === 'n/a') return '';

        // ISO-639-2/B mapping (Matroska/MKV uses ISO-639-2)
        var map = {
            en: 'eng',
            eng: 'eng',
            english: 'eng',
            fr: 'fre',
            fra: 'fre',
            fre: 'fre',
            french: 'fre',
            de: 'ger',
            deu: 'ger',
            ger: 'ger',
            german: 'ger',
            es: 'spa',
            spa: 'spa',
            spanish: 'spa',
            it: 'ita',
            ita: 'ita',
            italian: 'ita',
            pt: 'por',
            por: 'por',
            portuguese: 'por',
            nl: 'dut',
            nld: 'dut',
            dut: 'dut',
            dutch: 'dut',
            sv: 'swe',
            swe: 'swe',
            swedish: 'swe',
            no: 'nor',
            nor: 'nor',
            norwegian: 'nor',
            nb: 'nor',
            nob: 'nor',
            nn: 'nor',
            nno: 'nor',
            da: 'dan',
            dan: 'dan',
            danish: 'dan',
            fi: 'fin',
            fin: 'fin',
            finnish: 'fin',
            ru: 'rus',
            rus: 'rus',
            russian: 'rus',
            uk: 'ukr',
            ukr: 'ukr',
            ukrainian: 'ukr',
            pl: 'pol',
            pol: 'pol',
            polish: 'pol',
            cs: 'cze',
            ces: 'cze',
            cze: 'cze',
            czech: 'cze',
            sk: 'slo',
            slk: 'slo',
            slo: 'slo',
            slovak: 'slo',
            bg: 'bul',
            bul: 'bul',
            bulgarian: 'bul',
            sr: 'srp',
            srp: 'srp',
            serbian: 'srp',
            hr: 'hrv',
            hrv: 'hrv',
            croatian: 'hrv',
            sl: 'slv',
            slv: 'slv',
            slovenian: 'slv',
            ja: 'jpn',
            jpn: 'jpn',
            japanese: 'jpn',
            ko: 'kor',
            kor: 'kor',
            korean: 'kor',
            zh: 'chi',
            zho: 'chi',
            chi: 'chi',
            chinese: 'chi',
            mandarin: 'chi',
            ar: 'ara',
            ara: 'ara',
            arabic: 'ara',
            he: 'heb',
            iw: 'heb',
            heb: 'heb',
            hebrew: 'heb',
            fa: 'per',
            fas: 'per',
            per: 'per',
            persian: 'per',
            hi: 'hin',
            hin: 'hin',
            hindi: 'hin',
            th: 'tha',
            tha: 'tha',
            thai: 'tha',
            vi: 'vie',
            vie: 'vie',
            vietnamese: 'vie',
            id: 'ind',
            ind: 'ind',
            indonesian: 'ind',
            ms: 'may',
            msa: 'may',
            may: 'may',
            malay: 'may',
            el: 'gre',
            ell: 'gre',
            gre: 'gre',
            greek: 'gre',
            tr: 'tur',
            tur: 'tur',
            turkish: 'tur',
            hu: 'hun',
            hun: 'hun',
            hungarian: 'hun',
            et: 'est',
            est: 'est',
            estonian: 'est',
            lv: 'lav',
            lav: 'lav',
            latvian: 'lav',
            lt: 'lit',
            lit: 'lit',
            lithuanian: 'lit',
            ro: 'rum',
            ron: 'rum',
            rum: 'rum',
            romanian: 'rum'
        };

        if (map[raw]) return map[raw];

        // If it's already a 3-letter code, keep it as-is
        if (/^[a-z]{3}$/.test(raw)) return raw;

        return '';
    }

    /**
     * Convert ISO-639-2/B code to BCP47 (prefers 2-letter codes)
     * @param {string} code - ISO-639-2/B code (e.g., "eng", "fre")
     * @returns {string} BCP47 code (e.g., "en", "fr") or empty string
     */
    iso6392bToBcp47(code) {
        var raw = this.safeString(code).trim().toLowerCase();
        if (!raw) return '';
        if (raw === 'und' || raw === 'unknown' || raw === 'none' || raw === 'n/a') return '';

        // Already BCP47 (e.g. "fr", "fr-ca")
        if (/^[a-z]{2}(-[a-z0-9]{2,8})*$/i.test(raw)) return raw.toLowerCase();

        // ISO-639-2/B to ISO-639-1 mapping (preferred for BCP47)
        var mapToIso1 = {
            eng: 'en',
            fre: 'fr',
            ger: 'de',
            spa: 'es',
            ita: 'it',
            por: 'pt',
            dut: 'nl',
            swe: 'sv',
            nor: 'no',
            dan: 'da',
            fin: 'fi',
            rus: 'ru',
            ukr: 'uk',
            pol: 'pl',
            cze: 'cs',
            slo: 'sk',
            bul: 'bg',
            srp: 'sr',
            hrv: 'hr',
            slv: 'sl',
            jpn: 'ja',
            kor: 'ko',
            chi: 'zh',
            ara: 'ar',
            heb: 'he',
            per: 'fa',
            hin: 'hi',
            tha: 'th',
            vie: 'vi',
            ind: 'id',
            may: 'ms',
            gre: 'el',
            tur: 'tr',
            hun: 'hu',
            est: 'et',
            lav: 'lv',
            lit: 'lt',
            rum: 'ro'
        };
        if (mapToIso1[raw]) return mapToIso1[raw];

        // Try FileFlows LanguageHelper if available
        try {
            if (typeof LanguageHelper !== 'undefined' && LanguageHelper) {
                var name = LanguageHelper.GetEnglishFor(raw);
                var iso1 = LanguageHelper.GetIso1Code(name);
                if (iso1) return String(iso1).trim().toLowerCase();
            }
        } catch (err) {}

        // Fallback: use 3-letter code as BCP47 primary language subtag
        if (/^[a-z]{3}$/i.test(raw)) return raw;

        return '';
    }

    /**
     * Guess language from text (track title, filename, etc.)
     * @param {string} text - Text to analyze
     * @returns {string} ISO-639-2/B code or empty string
     */
    guessLanguageFromText(text) {
        var s = this.safeString(text).toLowerCase();
        if (!s) return '';

        // Conservative patterns to avoid false positives
        var candidates = [
            { iso: 'eng', re: /(^|[^a-z])(eng|english)([^a-z]|$)/i },
            { iso: 'fre', re: /(^|[^a-z])(fre|fra|french)([^a-z]|$)/i },
            { iso: 'ger', re: /(^|[^a-z])(ger|deu|german)([^a-z]|$)/i },
            { iso: 'spa', re: /(^|[^a-z])(spa|spanish|español)([^a-z]|$)/i },
            { iso: 'ita', re: /(^|[^a-z])(ita|italian)([^a-z]|$)/i },
            { iso: 'por', re: /(^|[^a-z])(por|portuguese)([^a-z]|$)/i },
            { iso: 'dut', re: /(^|[^a-z])(dut|nld|dutch)([^a-z]|$)/i },
            { iso: 'rus', re: /(^|[^a-z])(rus|russian)([^a-z]|$)/i },
            { iso: 'jpn', re: /(^|[^a-z])(jpn|japanese)([^a-z]|$)/i },
            { iso: 'kor', re: /(^|[^a-z])(kor|korean)([^a-z]|$)/i },
            { iso: 'chi', re: /(^|[^a-z])(chi|zho|chinese|mandarin)([^a-z]|$)/i },
            { iso: 'ara', re: /(^|[^a-z])(ara|arabic)([^a-z]|$)/i },
            { iso: 'heb', re: /(^|[^a-z])(heb|hebrew)([^a-z]|$)/i },
            { iso: 'hin', re: /(^|[^a-z])(hin|hindi)([^a-z]|$)/i },
            { iso: 'tha', re: /(^|[^a-z])(tha|thai)([^a-z]|$)/i },
            { iso: 'vie', re: /(^|[^a-z])(vie|vietnamese)([^a-z]|$)/i },
            { iso: 'ind', re: /(^|[^a-z])(ind|indonesian)([^a-z]|$)/i }
        ];

        for (var i = 0; i < candidates.length; i++) {
            if (candidates[i].re.test(s)) return candidates[i].iso;
        }
        return '';
    }
}
