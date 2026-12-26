'use strict';

/**
 * Compatibility facade for MCP consumers and legacy tests.
 * Delegates all citation formatting directly to `src/shared/citationFormat.cjs`
 * so Desktop and MCP emit byte-identical output across all 7 formats.
 */

module.exports = require('../../src/shared/citationFormat.cjs');
