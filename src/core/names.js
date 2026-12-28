'use strict';
// When two file names mean the same file. Windows and Mac don't tell capitals
// apart, and an accented letter can be written as one sign or as a letter with
// an accent behind it. Linux tells all of these apart, but the other computer
// may not, so in the shared folder they are one name everywhere.
const keyOf = (rel) => rel.normalize('NFC').toLowerCase();

module.exports = { keyOf };
