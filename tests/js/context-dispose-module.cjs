const fs = require('fs');

// Context dispose: records how many tasks used the env before it was dropped
module.exports = (env) => fs.writeFileSync(env.marker, String(env.calls));
