import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { getGoalPlan, previewGoalPlan, postGoalPlanWeight, postGoalPlanWorkouts, putGoalPlan, putGoalPlanTask } from '../controllers/coachPlanController.js';

const router = Router();
router.get('/plan/goal', requireAuth, getGoalPlan);
router.post('/plan/goal/preview', requireAuth, previewGoalPlan);
router.post('/plan/goal/weight', requireAuth, postGoalPlanWeight);
router.post('/plan/goal/workouts', requireAuth, postGoalPlanWorkouts);
router.put('/plan/goal', requireAuth, putGoalPlan);
router.put('/plan/goal/task', requireAuth, putGoalPlanTask);
export default router;
