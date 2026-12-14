#!/usr/bin/env node
'use strict';

process.noAsar = true;

const quotaBar = require('./quota-bar/setup.cjs');
const sidebarGroups = require('./sidebar-groups/setup.cjs');

sidebarGroups.applyPatch(true);
quotaBar.applyPatch(true);
