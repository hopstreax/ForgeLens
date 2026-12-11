const fs = require("fs");
const dynMod = require(dynamicPath);

function loadConfig(path, ...flags) {
  const lazy = import("./lazy");
  const obj = { require: (x) => x };
  obj.require("not-a-module");
  return fs.readFileSync(path);
}

const formatName = (first, last = "Doe") => `${first} ${last}`;
var globalFlag = true;

module.exports = { loadConfig, formatName };
