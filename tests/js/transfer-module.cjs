const { transfer } = require('../../lib/transfer');

module.exports = (size) => {
    const out = new Uint8Array(size).fill(9);
    return transfer(out, [out]);
};
