#!/usr/bin/env node
'use strict';

process.noAsar = true;

const quotaBar = require('./quota-bar/setup.cjs');
const sidebarGroups = require('./sidebar-groups/setup.cjs');

quotaBar.applyPatch(false);
sidebarGroups.applyPatch(false);
