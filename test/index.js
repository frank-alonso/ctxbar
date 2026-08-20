#!/usr/bin/env node
'use strict';
const path = require('path');
const { report } = require('./harness');

require('./meter.test');
require('./config.test');
require('./bridge.test');
require('./monitor.test');
require('./install.test');

process.exit(report() ? 0 : 1);
