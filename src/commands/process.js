const fs = require('fs-extra');
const path = require('path');
const ConsoleFormatter = require('../utils/ConsoleFormatter');
const StorageService = require('../services/StorageService');
const APIClient = require('../services/APIClient');
const MetadataService = require('../services/MetadataService');
const TranscriptService = require('../services/TranscriptService');
const LinkManager = require('../services/LinkManager');
const MaintenanceService = require('../services/MaintenanceService');
const pathResolver = require('../utils/pathResolver');
const { logger } = require('../utils/Logger');
const {
  VIDEO_ID_LENGTH,
  VIDEO_ID_PATTERN,
  YOUTUBE_URL_PATTERNS,
} = require('../utils/YouTubeConstants');

/**
 * Process Command Handler
 *
 * Implements FR-8.1 main command, TR-1 processing pipeline
 *
 * Input sources (mutually exclusive):
 * - CLI arguments: YouTube URLs and/or bare 11-char video IDs, comma- or
 *   space-separated, mixed freely (e.g. `transcriptor URL,ID,URL`)
 * - youtube.md in the current directory (used when no arguments given)
 *
 * Output contract (AI-friendly): default mode prints exactly one line per
 * video - `<relative-path>` or `failed <input>: <error>`. All other detail,
 * including cached/fetched origin, is verbose-only (-v); -q suppresses
 * success lines too.
 *
 * Security considerations (TR-13, Security):
 * - Validate file size before reading (max 10MB)
 * - Sanitize inputs before logging
 * - Use absolute paths to prevent traversal attacks
 * - Validate video ID format before processing
 *
 * @param {string[]} cliArgs - Raw positional CLI arguments (may be empty)
 * @returns {Promise<Object>} Result object with success status
 */
async function processCommand(cliArgs = []) {
  try {
    logger.verbose('=== Processing YouTube Transcripts ===');

    // Initialize dependencies
    const storageService = new StorageService(pathResolver);
    await storageService.initialize();

    const apiKey = process.env.SCRAPE_CREATORS_API_KEY;
    if (!apiKey) {
      throw new Error(
        'SCRAPE_CREATORS_API_KEY not found in environment. Please set it in .env file.'
      );
    }

    const apiClient = new APIClient(apiKey);
    await apiClient.initialize();

    const metadataService = new MetadataService();

    // Auto-maintenance (implements FR-7.1, TR-14)
    const linkManager = new LinkManager(storageService, pathResolver);
    const maintenanceService = new MaintenanceService(storageService, linkManager);

    // Run integrity validation before processing inputs
    logger.verbose('[Maintenance] Running integrity validation...');
    const validationResults = await maintenanceService.validateIntegrity();
    reportValidationResults(validationResults);

    const transcriptService = new TranscriptService(
      storageService,
      apiClient,
      metadataService,
      pathResolver
    );

    // Step 1: Collect raw inputs from CLI arguments or youtube.md
    const { rawInputs, source } = await collectInputs(cliArgs);
    if (rawInputs === null) {
      // youtube.md missing and no arguments - already reported
      process.exitCode = 1;
      return { success: false, reason: 'missing_file' };
    }

    // Step 2: Resolve each input to a video ID + canonical URL
    const { items, invalid } = resolveInputs(rawInputs);

    // Unresolvable inputs get a failed line but never abort the batch (FR-10.1)
    for (const badInput of invalid) {
      logger.error(`failed ${sanitizeForLog(badInput)}: not a valid YouTube URL or video ID`);
    }

    const uniqueItems = deduplicateItems(items);

    if (uniqueItems.length === 0 && invalid.length === 0) {
      logger.error(
        source === 'args'
          ? 'No valid YouTube URLs or video IDs provided'
          : 'No valid YouTube URLs or video IDs found in youtube.md'
      );
      process.exitCode = 1;
      return { success: false, reason: 'no_urls' };
    }

    // Step 3: Process resolved items
    let results = null;
    if (uniqueItems.length > 0) {
      results = await processItems(transcriptService, uniqueItems);
    }

    // Step 4: Display verbose summary (per-video lines already emitted)
    displayResults(results, uniqueItems.length);

    const succeeded = results ? results.processed : 0;
    if (succeeded === 0) {
      // Every input failed (or was invalid) - signal failure to callers
      process.exitCode = 1;
    }

    return { success: succeeded > 0, results };
  } catch (error) {
    logger.error(`Error processing transcripts: ${error.message}`);

    // Show stack trace for debugging
    if (process.env.DEBUG) {
      logger.error('Stack trace:');
      logger.error(error.stack);
    }

    process.exitCode = 1;
    return { success: false, error: error.message };
  }
}

/**
 * Report maintenance validation results (verbose-only detail)
 * Implements FR-7.1, TR-14 reporting
 *
 * @param {Object} validationResults - Results from MaintenanceService
 */
function reportValidationResults(validationResults) {
  if (validationResults.orphaned > 0 || validationResults.errors.length > 0) {
    logger.verbose('[Maintenance] Validation complete:');
    logger.verbose(`  Entries checked: ${validationResults.checked}`);
    logger.verbose(`  Orphans removed: ${validationResults.orphaned}`);

    if (validationResults.linksRemoved > 0) {
      logger.verbose(`  Copies removed: ${validationResults.linksRemoved}`);
    }
    if (validationResults.linksFailed > 0) {
      logger.verbose(`  Copies failed to remove: ${validationResults.linksFailed}`);
    }
    if (validationResults.errors.length > 0) {
      logger.verbose(`  Errors encountered: ${validationResults.errors.length}`);
      if (process.env.DEBUG) {
        logger.verbose('  First errors:');
        validationResults.errors.slice(0, 3).forEach((err) => {
          logger.verbose(`    ${err.videoId}: ${err.error}`);
        });
      }
    }
  } else {
    logger.verbose('[Maintenance] Registry validation passed');
  }
}

/**
 * Collect raw inputs from CLI arguments or youtube.md
 * Implements FR-1.1 URL input processing, FR-1.2 missing-file handling
 *
 * @param {string[]} cliArgs - Raw positional CLI arguments
 * @returns {Promise<{rawInputs: string[]|null, source: string}>}
 */
async function collectInputs(cliArgs) {
  // CLI arguments take precedence: comma- and/or space-separated list
  if (Array.isArray(cliArgs) && cliArgs.length > 0) {
    const rawInputs = cliArgs
      .flatMap((arg) => String(arg).split(','))
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    logger.verbose(`Found ${rawInputs.length} input(s) in command arguments`);
    return { rawInputs, source: 'args' };
  }

  // Fallback: youtube.md in current directory
  const inputFile = path.join(process.cwd(), 'youtube.md');

  // NOTE: path.join() with static filename is inherently safe
  // No traversal check needed - inputFile is always cwd/youtube.md
  const exists = await fs.pathExists(inputFile);

  if (!exists) {
    logger.error('Error: youtube.md not found and no URLs provided');
    logger.error(
      "Usage: transcriptor [urls...]  (YouTube URLs or video IDs, comma-separated; see 'transcriptor help')"
    );
    if (logger.isVerbose()) {
      displayHelp();
    }
    return { rawInputs: null, source: 'file' };
  }

  // Security: Validate file size before reading (prevent memory exhaustion)
  const stats = await fs.stat(inputFile);
  const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB per TR performance limits

  if (stats.size > MAX_FILE_SIZE) {
    throw new Error(
      `youtube.md exceeds maximum size (10MB). Current size: ${Math.round(stats.size / 1024 / 1024)}MB`
    );
  }

  const content = await readInputFile(inputFile);
  const rawInputs = parseInputLines(content);

  logger.verbose(
    `Found ${rawInputs.length} entr${rawInputs.length !== 1 ? 'ies' : 'y'} in youtube.md`
  );

  return { rawInputs, source: 'file' };
}

/**
 * Display help information
 * Implements FR-1.2 help display
 * Delegates to comprehensive help command (single source of truth)
 */
function displayHelp() {
  const helpCommand = require('./help');
  helpCommand();
}

/**
 * Read youtube.md file content
 * Implements FR-1.1 URL input processing
 *
 * @param {string} filepath - Absolute path to youtube.md
 * @returns {Promise<string>} File content
 * @throws {Error} If read fails
 */
async function readInputFile(filepath) {
  try {
    const content = await fs.readFile(filepath, 'utf-8');
    return content;
  } catch (error) {
    // TR-13: Handle file system errors
    if (error.code === 'EACCES') {
      throw new Error('Permission denied reading youtube.md - check file permissions');
    }
    throw new Error(`Failed to read youtube.md: ${error.message}`);
  }
}

/**
 * Parse candidate inputs from youtube.md content
 * Implements FR-1.1 - keeps every non-empty, non-comment line;
 * validity is decided later by resolveInputs()
 *
 * @param {string} content - File content
 * @returns {string[]} Array of candidate inputs (URLs or video IDs)
 */
function parseInputLines(content) {
  // Handle both Unix (LF) and Windows (CRLF) line endings
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * Resolve raw inputs into processable items
 * Accepts full YouTube URLs (watch, youtu.be, embed, /v/) and bare
 * 11-character video IDs; anything else lands in `invalid`
 *
 * @param {string[]} rawInputs - Candidate inputs
 * @returns {{items: Array<{input: string, videoId: string, url: string}>, invalid: string[]}}
 */
function resolveInputs(rawInputs) {
  const items = [];
  const invalid = [];

  for (const input of rawInputs) {
    // Bare video ID per TR-5 specification
    if (input.length === VIDEO_ID_LENGTH && VIDEO_ID_PATTERN.test(input)) {
      items.push({
        input,
        videoId: input,
        url: `https://www.youtube.com/watch?v=${input}`,
      });
      continue;
    }

    const videoId = extractVideoIdFromUrl(input);
    if (videoId) {
      items.push({ input, videoId, url: input });
    } else {
      invalid.push(input);
    }
  }

  return { items, invalid };
}

/**
 * Extract a valid video ID from a YouTube URL, or null
 * Implements TR-5 URL parsing algorithm (non-throwing variant)
 *
 * @param {string} url - Candidate URL
 * @returns {string|null} Video ID or null when not a valid YouTube URL
 */
function extractVideoIdFromUrl(url) {
  // Security: Basic format validation before processing
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) {
    return null;
  }

  for (const pattern of Object.values(YOUTUBE_URL_PATTERNS)) {
    const match = url.match(pattern);
    if (match && match[1]) {
      const videoId = match[1];
      if (videoId.length === VIDEO_ID_LENGTH && VIDEO_ID_PATTERN.test(videoId)) {
        return videoId;
      }
    }
  }

  return null;
}

/**
 * Remove duplicate items by video ID while preserving order
 * An ID and a URL of the same video count as one input
 *
 * @param {Array<{input: string, videoId: string, url: string}>} items - Resolved items
 * @returns {Array<{input: string, videoId: string, url: string}>} Deduplicated items
 */
function deduplicateItems(items) {
  const seen = new Set();
  const unique = [];

  for (const item of items) {
    if (!seen.has(item.videoId)) {
      seen.add(item.videoId);
      unique.push(item);
    } else {
      logger.verbose(`Skipping duplicate input: ${sanitizeForLog(item.input)}`);
    }
  }

  if (items.length !== unique.length) {
    const removed = items.length - unique.length;
    logger.verbose(`Removed ${removed} duplicate input${removed !== 1 ? 's' : ''}`);
  }

  return unique;
}

/**
 * Sanitize string for safe logging
 * Prevents log injection attacks
 *
 * @param {string} str - String to sanitize
 * @returns {string} Sanitized string (max 100 chars, printable ASCII only)
 */
function sanitizeForLog(str) {
  if (typeof str !== 'string') {
    return 'invalid';
  }
  // Limit length and remove non-printable characters
  return str.substring(0, 100).replace(/[^\x20-\x7E]/g, '');
}

/**
 * Process resolved items through TranscriptService
 * Implements TR-7 transcript processing workflow via delegation
 *
 * @param {TranscriptService} transcriptService - Service instance
 * @param {Array<{input: string, videoId: string, url: string}>} items - Deduplicated items
 * @param {string} projectDir - Project directory (defaults to cwd)
 * @returns {Promise<Object>} Batch processing results
 */
async function processItems(transcriptService, items, projectDir = process.cwd()) {
  // Ensure transcripts directory exists
  const transcriptsDir = path.join(projectDir, 'transcripts');

  // TR-13: Handle directory creation errors
  try {
    await fs.ensureDir(transcriptsDir);
  } catch (error) {
    if (error.code === 'EACCES') {
      throw new Error('Permission denied creating ./transcripts directory - check permissions');
    }
    throw new Error(`Failed to create transcripts directory: ${error.message}`);
  }

  logger.verbose(`Transcripts will be copied to: ${transcriptsDir}`);

  // Delegate to TranscriptService
  // FR-10.1: Service handles errors internally, continues processing
  return transcriptService.processBatch(items, projectDir);
}

/**
 * Display batch processing summary (verbose mode only)
 * Per-video result lines are emitted during processing; this adds the
 * aggregate box and error recap for -v runs
 *
 * @param {Object} results - Batch processing results from TranscriptService
 * @param {number} totalInputs - Total number of resolved inputs submitted
 */
function displayResults(results, totalInputs) {
  if (!results || !logger.isVerbose()) {
    return;
  }

  const formattedResults = ConsoleFormatter.formatBatchResults(results, totalInputs);
  ConsoleFormatter.displayBox('Processing Complete', formattedResults);

  if (results.errors && results.errors.length > 0) {
    logger.verbose('Errors encountered:');
    results.errors.forEach((err, index) => {
      // Security: Sanitize input before logging
      const sanitizedUrl = err.url ? sanitizeForLog(err.url) : 'unknown';
      const sanitizedError = err.error ? err.error.substring(0, 200) : 'unknown error';

      logger.verbose(`  ${index + 1}. ${sanitizedUrl}`);
      logger.verbose(`     ${sanitizedError}`);
    });
  }
}

module.exports = processCommand;
