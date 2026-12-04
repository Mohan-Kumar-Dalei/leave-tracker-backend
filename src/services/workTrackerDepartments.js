import env from '../config/env.js';

// Whether a department may use the work tracker at all (WORK_TRACKER_DEPARTMENTS,
// Content Integration by default). Its switch only shows, and only turns on, there.
export const workTrackerAllowed = (name = '') => env.workTrackerDepartments.includes(name.trim().toLowerCase());
