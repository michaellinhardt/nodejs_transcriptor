const fs = require('fs-extra');
const path = require('path');
const validators = require('../utils/validators');
const { logger } = require('../utils/Logger');

/**
 * Link Manager Service
 *
 * Provides transcripts to project-local directories as real file copies
 * of the central storage files (central storage remains the source of
 * truth and cache). Implements FR-4, TR-9.
 *
 * Note: earlier versions created symbolic links; legacy symlinks found at
 * the target location are transparently replaced by real copies.
 *
 * @class LinkManager
 */
class LinkManager {
  /**
   * @param {StorageService} storageService - Storage layer dependency
   * @param {Object} pathResolver - Path resolution utility
   */
  constructor(storageService, pathResolver) {
    // Guard: Validate dependencies injected
    if (!storageService) {
      throw new Error('LinkManager requires StorageService dependency');
    }
    if (!pathResolver) {
      throw new Error('LinkManager requires PathResolver dependency');
    }

    this.storage = storageService;
    this.paths = pathResolver;
  }

  /**
   * Copy transcript from central storage into project directory
   * Implements FR-4.1, TR-9 with cross-platform support
   * Supports metadata-based filenames
   *
   * Existing regular files (previous copies) and legacy symlinks at the
   * target path are replaced with a fresh copy; directories are refused.
   *
   * @param {string} videoId - YouTube video identifier (11 chars)
   * @param {string} projectDir - Absolute path to project directory
   * @returns {Promise<Object>} Result with success, path, replaced flags
   * @throws {Error} If validation fails or copy fails
   */
  async createLink(videoId, projectDir = process.cwd()) {
    // Security: Validate videoId format first
    if (!validators.isValidVideoId(videoId)) {
      throw new Error(`Invalid video ID format: ${videoId}`);
    }

    // Security: Validate projectDir is absolute and safe
    const absoluteProjectDir = path.resolve(projectDir);
    if (!path.isAbsolute(absoluteProjectDir)) {
      throw new Error('Project directory must be absolute path');
    }

    // Find existing transcript file (handles both old and new filename formats)
    const sourcePath = await this.storage.getTranscriptPath(videoId);
    if (!sourcePath) {
      throw new Error(`Source transcript not found: ${videoId}`);
    }

    // Use same filename for target as source
    const sourceFilename = path.basename(sourcePath);
    const targetDir = path.join(absoluteProjectDir, 'transcripts');
    const targetPath = path.join(targetDir, sourceFilename);

    // Validate source exists
    if (!(await fs.pathExists(sourcePath))) {
      throw new Error(`Source transcript not found: ${videoId} at ${sourcePath}`);
    }

    // Ensure target directory with race condition handling
    try {
      await fs.ensureDir(targetDir);
    } catch (dirError) {
      // EEXIST is safe (another process created it)
      if (dirError.code !== 'EEXIST') {
        throw new Error(`Failed to create target directory: ${dirError.message}`);
      }
    }

    // Check target status
    const validation = await this.validateTarget(targetPath);

    if (!validation.canProceed) {
      throw new Error(`Cannot create transcript copy: ${validation.message}\nPath: ${targetPath}`);
    }

    const replacing = validation.status !== 'none';
    if (replacing) {
      logger.verbose(`[Copy] Replacing existing ${validation.status}: ${targetPath}`);
    }

    try {
      // Remove any previous copy or legacy symlink, then copy fresh
      if (replacing) {
        await fs.remove(targetPath);
      }
      await fs.copy(sourcePath, targetPath);

      return {
        success: true,
        path: targetPath,
        replaced: replacing,
      };
    } catch (error) {
      if (error.code === 'EINVAL') {
        throw new Error(
          `Invalid path for transcript copy (${videoId}).\n` +
            `Source: ${sourcePath}\n` +
            `Target: ${targetPath}\n` +
            'Path may contain unsupported characters or null bytes.'
        );
      }

      // Platform-agnostic error
      throw new Error(`Transcript copy failed for ${videoId}: ${error.message}`);
    }
  }

  /**
   * Validate target path before copy creation
   * Existing files and symlinks are replaceable; directories are not
   *
   * @param {string} targetPath - Absolute path to target location
   * @returns {Promise<Object>} Validation result with status and canProceed flag
   * @private
   */
  async validateTarget(targetPath) {
    // Security: Validate path is absolute
    if (!path.isAbsolute(targetPath)) {
      throw new Error(`Target path must be absolute: ${targetPath}`);
    }

    try {
      const stats = await fs.lstat(targetPath); // lstat doesn't follow symlinks

      if (stats.isSymbolicLink()) {
        // Legacy symlink from previous versions - replace with real copy
        return {
          status: 'symlink',
          canProceed: true,
          message: 'Legacy symlink will be replaced with a real copy',
        };
      } else if (stats.isFile()) {
        // Existing copy from a previous run - refresh it
        return {
          status: 'file',
          canProceed: true,
          message: 'Existing copy will be refreshed',
        };
      } else if (stats.isDirectory()) {
        return {
          status: 'directory',
          canProceed: false,
          message: 'Directory exists at target path - manual intervention required',
        };
      } else {
        // Unknown file type (socket, device, etc.)
        return {
          status: 'unknown',
          canProceed: false,
          message: `Unknown file type at target path: ${stats.mode}`,
        };
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { status: 'none', canProceed: true };
      }

      // Permission errors during validation
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        return {
          status: 'permission_denied',
          canProceed: false,
          message: `Permission denied accessing target path: ${targetPath}`,
        };
      }

      if (error.code === 'EINVAL') {
        return {
          status: 'invalid_path',
          canProceed: false,
          message: `Invalid path format: ${targetPath}. May contain unsupported characters.`,
        };
      }

      throw error;
    }
  }

  /**
   * Remove single project-local transcript (copy or legacy symlink)
   * Idempotent - succeeds if already deleted
   *
   * @param {string} linkPath - Absolute path to copy/link
   * @returns {Promise<Object>} Result with success, path, skipped flags
   * @throws {Error} If path is a directory or permission denied
   */
  async removeLink(linkPath) {
    // Security: Validate path is absolute
    if (!path.isAbsolute(linkPath)) {
      throw new Error(`Link path must be absolute: ${linkPath}`);
    }

    try {
      // Only remove files and symlinks - never directories (safety check)
      const stats = await fs.lstat(linkPath);

      if (!stats.isSymbolicLink() && !stats.isFile()) {
        throw new Error(`Path is not a transcript copy or symlink: ${linkPath}`);
      }

      await fs.unlink(linkPath);
      return { success: true, path: linkPath };
    } catch (error) {
      if (error.code === 'ENOENT') {
        // Already removed, not an error (idempotent)
        return { success: true, path: linkPath, skipped: true };
      }

      if (error.code === 'EACCES' || error.code === 'EPERM') {
        throw new Error(`Permission denied removing: ${linkPath}`);
      }

      if (error.code === 'EINVAL') {
        throw new Error(
          `Invalid path for removal: ${linkPath}. Path may contain unsupported characters.`
        );
      }

      throw error;
    }
  }

  /**
   * Remove all tracked links for a video ID
   * Registry entries no longer track link locations (Task 11.4), so this
   * is effectively a no-op kept for MaintenanceService compatibility
   *
   * @param {string} videoId - YouTube video identifier
   * @returns {Promise<Object>} Results with removed, skipped, errors counts
   */
  async removeAllLinks(videoId) {
    // Security: Validate videoId format
    if (!validators.isValidVideoId(videoId)) {
      throw new Error(`Invalid video ID format: ${videoId}`);
    }

    const registry = await this.storage.loadRegistry();
    const entry = registry[videoId];

    // Guard: Handle missing or empty entries
    if (!entry) {
      return { removed: 0, skipped: 0, errors: [], message: 'No registry entry found' };
    }

    if (!Array.isArray(entry.links) || entry.links.length === 0) {
      return { removed: 0, skipped: 0, errors: [], message: 'No links to remove' };
    }

    const results = {
      removed: 0,
      skipped: 0,
      errors: [],
    };

    // Process all links (fail-safe: continue on errors)
    for (const linkPath of entry.links) {
      try {
        const result = await this.removeLink(linkPath);
        if (result.skipped) {
          results.skipped++;
        } else {
          results.removed++;
        }
      } catch (error) {
        results.errors.push({
          path: linkPath,
          error: error.message,
          code: error.code,
        });
      }
    }

    // Update registry: Keep only links that failed to delete
    const failedPaths = results.errors.map((e) => e.path);
    entry.links = entry.links.filter((link) => failedPaths.includes(link));

    // Save registry if any changes occurred
    if (results.removed > 0 || results.skipped > 0) {
      try {
        await this.storage.saveRegistry(registry);
      } catch (saveError) {
        // Critical: Links removed but registry update failed
        logger.error(
          `[Copy] Copies removed but registry update failed for ${videoId}: ${saveError.message}`
        );
        results.registryUpdateFailed = true;
      }
    }

    return results;
  }
}

module.exports = LinkManager;
