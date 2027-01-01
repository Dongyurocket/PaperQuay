'use strict';

const ALL_OPERATION_SPECS = Object.freeze([
  ...require('./papersOps.cjs'),
  ...require('./ragAndMineruOps.cjs'),
  ...require('./notesAndQaOps.cjs'),
  ...require('./attachmentsAndNamingOps.cjs'),
  ...require('./graphZoteroSystemOps.cjs'),
].sort((a, b) => a.order - b.order));

if (ALL_OPERATION_SPECS.length !== 105 || new Set(ALL_OPERATION_SPECS.map((s) => s.name)).size !== 105) {
  throw new Error('Operation specifications must contain exactly 105 unique tools');
}

/** @param {Record<string, any>} spec */
function projectMcpToolDefinition(spec) {
  const definition = {
    name: spec.name, domain: spec.domain, method: spec.method,
    annotations: spec.annotations, description: spec.description, inputSchema: spec.inputSchema,
    ...(spec.toolHasWriteClass ? { writeClass: spec.canonical.writeClass } : {}),
    ...(Object.hasOwn(spec, 'conditional') ? { conditional: spec.conditional } : {}),
  };
  return definition;
}

/** @param {readonly Record<string, any>[]} [specs] */
function deriveCoreProfileToolNames(specs = ALL_OPERATION_SPECS) {
  return Object.freeze(specs.filter((s) => s.canonical.profiles.includes('core'))
    .slice().sort((a, b) => a.coreOrder - b.coreOrder).map((s) => s.name));
}

/** @param {readonly Record<string, any>[]} [specs] */
function deriveCanonicalToolMappings(specs = ALL_OPERATION_SPECS) {
  return Object.freeze(Object.fromEntries(specs.map((s) => [s.name, s.canonical])));
}

/** @param {Record<string, any>} spec */
function projectDomainOperation(spec) {
  const canonical = spec.canonical;
  return {
    operationId: canonical.operationId, domain: spec.domain,
    readOnly: spec.annotations.readOnlyHint, writeClass: canonical.writeClass,
    ...spec.domainOperation,
    inputSchema: spec.inputSchema,
    cliMeta: {
      path: canonical.path, positionals: canonical.positionals || [], flags: [],
      supportsJsonl: canonical.supportsJsonl === true,
      ...spec.domainOperation.cliMeta,
    },
    mcpMeta: {
      name: spec.name, description: spec.description, annotations: spec.annotations,
      profiles: canonical.profiles, ...spec.domainOperation.mcpMeta,
    },
  };
}

/**
 * Bind domain handlers while preserving legacy exported operation metadata.
 * The handlers retain their original context and cancellation signatures.
 * @param {string} domainKey
 * @param {Record<string, (ctx: any, input: any) => any>} handlersMap
 */
function bindDomainOperations(domainKey, handlersMap) {
  const specs = ALL_OPERATION_SPECS.filter((s) => s.domain === domainKey && Object.hasOwn(handlersMap, s.name));
  const { defineOperation } = require('../operationCatalog.cjs');
  const operationDefinitions = Object.freeze(specs.map((spec) => defineOperation({
    ...projectDomainOperation(spec), handler: handlersMap[spec.name],
  })));
  const toolDefinitions = Object.freeze(specs.map(projectMcpToolDefinition));
  return { operationDefinitions, toolDefinitions };
}

/** @param {string} name */
function requiresAttachmentValidation(name) {
  const spec = ALL_OPERATION_SPECS.find((s) => s.name === name);
  return spec?.domain === 'pdfAttachments' || spec?.domain === 'translatedPdfs';
}

module.exports = { requiresAttachmentValidation,
  ALL_OPERATION_SPECS, projectMcpToolDefinition, deriveCoreProfileToolNames,
  deriveCanonicalToolMappings, projectDomainOperation, bindDomainOperations,
};
