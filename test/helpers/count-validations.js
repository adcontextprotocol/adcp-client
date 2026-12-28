const { getValidator } = require('../../dist/lib/validation/schema-loader.js');

/** Count how often answers of `tool` are validated against each of `releases`: every run sets the validator's errors. */
function countValidations(t, tool, ...releases) {
  const validations = { count: 0 };
  for (const validate of releases.map(release => getValidator(tool, 'sync', release))) {
    let errors = validate.errors;
    Object.defineProperty(validate, 'errors', {
      configurable: true,
      get: () => errors,
      set: next => {
        validations.count++;
        errors = next;
      },
    });
    t.after(() => Object.defineProperty(validate, 'errors', { configurable: true, writable: true, value: errors }));
  }
  return validations;
}

module.exports = { countValidations };
