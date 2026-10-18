'use strict';
// 动作定义：process 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { processEndDef } = require('../_shared');
def(processEndDef(false));
def(processEndDef(true));
