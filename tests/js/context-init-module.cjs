const path = require('path');

// Context init loaded with MODULE: can use require() for heavy dependencies
module.exports = (label) => ({ label, sep: path.sep, calls: 0 });
