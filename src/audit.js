'use strict';
const { nowIso } = require('./util');
function makeAudit(db) {
  const ins = db.prepare('INSERT INTO audit_log(at_utc,actor_user_id,action,entity,entity_id,before_json,after_json,reason) VALUES(?,?,?,?,?,?,?,?)');
  return (actor, action, entity, entityId, before, after, reason) =>
    ins.run(nowIso(), actor ?? null, action, entity, entityId == null ? null : String(entityId),
      before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), reason || null);
}
module.exports = { makeAudit };
