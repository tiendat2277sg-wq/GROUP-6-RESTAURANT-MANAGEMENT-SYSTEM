/**
 * Named-parameter query helpers used by customer.controller / manager.controller /
 * menu.controller.
 *
 * This file used to open its OWN connection pool with its own config and its own
 * (different) date/timezone handling. It is now a thin adapter over the single shared
 * pool in ../db.js, so the app has one pool, one config and one time handling
 * (SQL clock functions are rewritten to Vietnam time there). The exported API
 * (query, withTransaction, sql) and the parameter typing rules are unchanged.
 */
import sql from '../sql-driver.js';
import { getRawPool } from '../db.js';

function bindNamed(request, params, { compactInts = false } = {}) {
  for (const [key, val] of Object.entries(params)) {
    if (val === null || val === undefined) {
      request.input(key, sql.NVarChar, null);
    } else if (val instanceof Date) {
      request.input(key, sql.DateTime2, val);
    } else if (typeof val === 'boolean') {
      request.input(key, sql.Bit, val ? 1 : 0);
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new Error(`${compactInts ? 'Transaction param' : 'Parameter'} "${key}" is not ${compactInts ? 'finite' : 'a finite number'}: ${val}`);
      }
      if (Number.isInteger(val)) {
        if (compactInts && val >= -32768 && val <= 32767) request.input(key, sql.SmallInt, val);
        else if (compactInts && val >= 0 && val <= 255) request.input(key, sql.TinyInt, val);
        else request.input(key, sql.Int, val);
      } else {
        request.input(key, sql.Decimal(12, 2), val);
      }
    } else {
      request.input(key, sql.NVarChar, String(val));
    }
  }
  return request;
}

export async function query(sqlText, params = {}) {
  const pool = await getRawPool();
  const result = await bindNamed(pool.request(), params).query(sqlText);
  return result.recordset ?? [];
}

export async function withTransaction(callback) {
  const pool = await getRawPool();
  const transaction = new sql.Transaction(pool);
  await transaction.begin();

  const txRequest = async (sqlText, params = {}) => {
    const result = await bindNamed(new sql.Request(transaction), params, { compactInts: true }).query(sqlText);
    return result.recordset ?? [];
  };

  try {
    const result = await callback(txRequest);
    await transaction.commit();
    return result;
  } catch (err) {
    try { await transaction.rollback(); } catch (_) { /* already aborted */ }
    throw err;
  }
}

export { sql };
