'use strict';

const pdfAttachments = require('./pdfAttachments.cjs');

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
async function attachTranslatedPdf(service, options = {}) {
  if (options.previewVersion === undefined) throw previewRequired('attach-translation');
  const result = await pdfAttachments.commit(service, pdfAttachments.attachTranslation, options);
  service.recordMutation();
  return result;
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
async function removeTranslatedPdf(service, options = {}) {
  if (options.previewVersion === undefined) throw previewRequired('remove');
  const result = await pdfAttachments.commit(service, pdfAttachments.removeTranslation, options);
  service.recordMutation();
  return result;
}

function previewRequired(action) {
  return Object.assign(new Error(`Translated PDF changes require preview confirmation. Call preview_attachment_change with action '${action}', then repeat the same parameters with previewVersion, expectedUpdatedAt and requestId.`), {
    code: 'PREVIEW_REQUIRED',
    details: { previewTool: 'preview_attachment_change', action, requiredParameters: ['previewVersion', 'expectedUpdatedAt', 'requestId'] },
  });
}

module.exports = {
  attachTranslatedPdf,
  removeTranslatedPdf,
};
