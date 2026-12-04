import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser, isAdminRole } from '@/lib/auth';
import { parseNextSteps, splitValue } from '@/lib/nextSteps';

const ATTEND_SQL_REGEX = "\\m(attend|attending|worship with us|join us|join our|coming|be joining)\\M";
const ATTEND_FALLBACK_SQL_REGEX = "\\m(register|registered|ticket|tickets|coming)\\M";
const ATTEND_EXCLUDE_SQL_REGEX = "\\m(bus|transport|transportation|sms|text message|volunteer|volunteering|volunteered|serve|serving)\\M";
const VOLUNTEER_SQL_REGEX = "\\m(volunteer|volunteering|volunteered|serve|serving)\\M";
const TRANSPORT_SQL_REGEX = "\\m(bus|transport|transportation)\\M";
const YES_SQL_REGEX = "\\myes\\M";

const ATTEND_JS_RE = /\b(attend|attending|worship with us|join us|join our|coming|be joining)\b/i;
const ATTEND_FALLBACK_JS_RE = /\b(register|registered|ticket|tickets|coming)\b/i;
const ATTEND_EXCLUDE_JS_RE = /\b(bus|transport|transportation|sms|text message|volunteer|volunteering|volunteered|serve|serving)\b/i;
const VOLUNTEER_JS_RE = /\b(volunteer|volunteering|volunteered|serve|serving)\b/i;
const TRANSPORT_JS_RE = /\b(bus|transport|transportation)\b/i;
const YES_JS_RE = /\byes\b/i;

/**
 * GET /api/admin/campaign-responses?campaignId=xxx
 * Returns structured question & answer metrics, response distributions (Yes/No/etc.),
 * actions triggered, and recent call feedbacks for a campaign.
 */
export async function GET(request) {
  try {
    const session = await getSessionUser();
    if (!session || !isAdminRole(session.role)) {
      return NextResponse.json({ error: 'Unauthorized. Admin access required.' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    let campaignId = searchParams.get('campaignId');

    // If no campaignId passed, default to the most active/recent campaign
    if (!campaignId) {
      const defaultCamp = await query(`
        SELECT id FROM campaigns 
        ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC 
        LIMIT 1
      `);
      if (defaultCamp.length > 0) {
        campaignId = defaultCamp[0].id;
      }
    }

    if (!campaignId) {
      return NextResponse.json({ error: 'No campaigns found' }, { status: 404 });
    }

    // 1. Fetch Campaign info
    const campRows = await query(
      `SELECT id, name, description, status, call_mode, next_steps_options, created_at 
       FROM campaigns WHERE id = $1`,
      [campaignId]
    );

    if (campRows.length === 0) {
      return NextResponse.json({ error: 'Campaign not found' }, { status: 404 });
    }

    const campaign = campRows[0];
    const groups = parseNextSteps(campaign.next_steps_options || []);

    // 2. Fetch answer aggregates from confirmed (or AI extracted fallback)
    const answerRows = await query(`
      SELECT 
        elem.value as answer,
        COUNT(*)::int as count
      FROM qa_results qa
      JOIN calls c ON c.id = qa.call_id
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE 
          WHEN qa.next_steps_confirmed IS NOT NULL AND jsonb_typeof(qa.next_steps_confirmed) = 'array' AND jsonb_array_length(qa.next_steps_confirmed) > 0 
          THEN qa.next_steps_confirmed 
          WHEN qa.next_steps_extracted IS NOT NULL AND jsonb_typeof(qa.next_steps_extracted) = 'array'
          THEN qa.next_steps_extracted
          ELSE '[]'::jsonb
        END
      ) AS elem(value)
      WHERE c.campaign_id = $1
      GROUP BY elem.value
      ORDER BY count DESC
    `, [campaignId]);

    const answerCounts = {};
    let totalSMSSent = 0;

    const hasExplicitAttendQuestion = groups.some(
      g => g.type === 'question' && ATTEND_JS_RE.test(g.label) && !ATTEND_EXCLUDE_JS_RE.test(g.label)
    );

    answerRows.forEach(r => {
      const val = r.answer;
      answerCounts[val] = r.count;

      const lower = val.toLowerCase();
      if (lower.includes('sms')) {
        totalSMSSent += r.count;
      }
    });

    const effectiveNextStepsExpr = `
      CASE 
        WHEN qa.next_steps_confirmed IS NOT NULL AND jsonb_typeof(qa.next_steps_confirmed) = 'array' AND jsonb_array_length(qa.next_steps_confirmed) > 0 
        THEN qa.next_steps_confirmed 
        WHEN qa.next_steps_extracted IS NOT NULL AND jsonb_typeof(qa.next_steps_extracted) = 'array'
        THEN qa.next_steps_extracted
        ELSE '[]'::jsonb
      END
    `;

    const attendSqlCondition = hasExplicitAttendQuestion
      ? `
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(${effectiveNextStepsExpr}) AS elem(val)
          WHERE elem.val ~* '${ATTEND_SQL_REGEX}'
            AND elem.val !~* '${ATTEND_EXCLUDE_SQL_REGEX}'
            AND elem.val ~* '${YES_SQL_REGEX}'
        )
      `
      : `
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(${effectiveNextStepsExpr}) AS elem(val)
          WHERE elem.val ~* '${ATTEND_FALLBACK_SQL_REGEX}'
            AND elem.val !~* '${ATTEND_EXCLUDE_SQL_REGEX}'
            AND elem.val ~* '${YES_SQL_REGEX}'
        )
      `;

    const volunteerSqlCondition = `
      EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(${effectiveNextStepsExpr}) AS elem(val)
        WHERE elem.val ~* '${VOLUNTEER_SQL_REGEX}'
          AND elem.val ~* '${YES_SQL_REGEX}'
      )
    `;

    const transportSqlCondition = `
      EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(${effectiveNextStepsExpr}) AS elem(val)
        WHERE elem.val ~* '${TRANSPORT_SQL_REGEX}'
          AND elem.val ~* '${YES_SQL_REGEX}'
      )
    `;

    // Count distinct calls per KPI using the exact same SQL predicates as the roster filters
    // so KPI card counts always match the roster 1-to-1 and never double-count multi-question campaigns.
    const kpiCountRes = await query(`
      SELECT
        COUNT(DISTINCT c.id) FILTER (WHERE ${attendSqlCondition})::int as attend_count,
        COUNT(DISTINCT c.id) FILTER (WHERE ${volunteerSqlCondition})::int as volunteer_count,
        COUNT(DISTINCT c.id) FILTER (WHERE ${transportSqlCondition})::int as transport_count
      FROM qa_results qa
      JOIN calls c ON c.id = qa.call_id
      WHERE c.campaign_id = $1
    `, [campaignId]);

    const totalYesAttending = kpiCountRes[0]?.attend_count || 0;
    const totalYesVolunteer = kpiCountRes[0]?.volunteer_count || 0;
    const totalYesTransport = kpiCountRes[0]?.transport_count || 0;

    // 3. Structure into questions & actions
    const questions = [];
    const standaloneActions = [];

    groups.forEach(g => {
      if (g.type === 'question') {
        const optionStats = g.options.map(opt => {
          const exactKey = `${g.label} → ${opt}`;
          const count = answerCounts[exactKey] || 0;
          return { option: opt, count };
        });
        const totalAnswers = optionStats.reduce((sum, o) => sum + o.count, 0);
        questions.push({
          id: g.id,
          label: g.label,
          total: totalAnswers,
          options: optionStats.map(o => ({
            ...o,
            percent: totalAnswers > 0 ? Math.round((o.count / totalAnswers) * 100) : 0,
          })),
        });
      } else {
        const count = answerCounts[g.label] || 0;
        standaloneActions.push({
          id: g.id,
          label: g.label,
          count,
        });
      }
    });

    // 4. Testimonies & Notes count
    const notesCountRes = await query(`
      SELECT COUNT(*)::int as count
      FROM qa_results qa
      JOIN calls c ON c.id = qa.call_id
      WHERE c.campaign_id = $1
        AND (
          (qa.testimony_confirmed IS NOT NULL AND length(trim(qa.testimony_confirmed)) > 0)
          OR (qa.testimony_extracted IS NOT NULL AND length(trim(qa.testimony_extracted)) > 0)
        )
    `, [campaignId]);
    const totalNotes = notesCountRes[0]?.count || 0;

    // 5. Total calls & connections for this campaign
    const callStatsRes = await query(`
      SELECT 
        COUNT(*)::int as total_calls,
        COUNT(*) FILTER (WHERE agent_disposition = 'completed' OR call_status = 'completed')::int as connected_calls,
        COALESCE(AVG(duration_seconds) FILTER (WHERE duration_seconds > 0), 0)::int as avg_duration,
        COALESCE(AVG(qa.script_adherence_score), 0)::int as avg_script_score
      FROM calls c
      LEFT JOIN qa_results qa ON qa.call_id = c.id
      WHERE c.campaign_id = $1
    `, [campaignId]);
    const callStats = callStatsRes[0] || {};

    // 6. Attendee Feedback Feed (supports ?filter=volunteers, attending, transport, testimonies, all)
    const filter = searchParams.get('filter') || 'all';

    let feedbackCondition = `
      (
        jsonb_array_length(${effectiveNextStepsExpr}) > 0
        OR (qa.testimony_confirmed IS NOT NULL AND length(trim(qa.testimony_confirmed)) > 0)
        OR (qa.testimony_extracted IS NOT NULL AND length(trim(qa.testimony_extracted)) > 0)
      )
    `;

    if (filter === 'volunteers') {
      feedbackCondition = volunteerSqlCondition;
    } else if (filter === 'attending') {
      feedbackCondition = attendSqlCondition;
    } else if (filter === 'transport') {
      feedbackCondition = transportSqlCondition;
    } else if (filter === 'testimonies') {
      feedbackCondition = `
        (
          (qa.testimony_confirmed IS NOT NULL AND length(trim(qa.testimony_confirmed)) > 0)
          OR (qa.testimony_extracted IS NOT NULL AND length(trim(qa.testimony_extracted)) > 0)
        )
      `;
    }

    const recentFeedbacks = await query(`
      SELECT 
        c.id as call_id,
        c.initiated_at,
        c.duration_seconds,
        c.agent_disposition,
        l.id as lead_id,
        l.full_name as attendee_name,
        l.phone_number,
        l.metadata as lead_metadata,
        u.full_name as agent_name,
        ${effectiveNextStepsExpr} as next_steps_confirmed,
        COALESCE(NULLIF(trim(qa.testimony_confirmed), ''), NULLIF(trim(qa.testimony_extracted), '')) as testimony_confirmed,
        qa.transcript_summary,
        qa.script_adherence_score
      FROM qa_results qa
      JOIN calls c ON c.id = qa.call_id
      LEFT JOIN leads l ON l.id = c.lead_id
      LEFT JOIN users u ON u.id = c.agent_id
      WHERE c.campaign_id = $1
        AND ${feedbackCondition}
      ORDER BY c.initiated_at DESC
      LIMIT 5000
    `, [campaignId]);

    return NextResponse.json({
      campaign: {
        id: campaign.id,
        name: campaign.name,
        status: campaign.status,
        callMode: campaign.call_mode,
      },
      summary: {
        totalCalls: callStats.total_calls || 0,
        connectedCalls: callStats.connected_calls || 0,
        avgDuration: callStats.avg_duration || 0,
        avgScriptScore: callStats.avg_script_score || 0,
        totalNotes,
        totalYesAttending,
        totalYesVolunteer,
        totalYesTransport,
        totalSMSSent,
      },
      questions,
      standaloneActions,
      recentFeedbacks: recentFeedbacks.map(f => {
        const meta = f.lead_metadata || {};
        const answers = Array.isArray(f.next_steps_confirmed) ? f.next_steps_confirmed : [];
        const optedToServe = answers.some(a => VOLUNTEER_JS_RE.test(a) && YES_JS_RE.test(a));
        const isAttending = answers.some(a =>
          (hasExplicitAttendQuestion ? ATTEND_JS_RE.test(a) : ATTEND_FALLBACK_JS_RE.test(a)) &&
          !ATTEND_EXCLUDE_JS_RE.test(a) &&
          YES_JS_RE.test(a)
        );
        const needsTransport = answers.some(a => TRANSPORT_JS_RE.test(a) && YES_JS_RE.test(a));

        return {
          callId: f.call_id,
          leadId: f.lead_id,
          time: f.initiated_at,
          duration: f.duration_seconds,
          disposition: f.agent_disposition,
          attendeeName: f.attendee_name || 'Anonymous Attendee',
          phone: f.phone_number || '',
          email: meta.email || meta.Email || '',
          zone: meta.zone || meta.Zone || '',
          refId: meta.id || '',
          agentName: f.agent_name || 'Volunteer Caller',
          answers,
          optedToServe,
          isAttending,
          needsTransport,
          testimony: f.testimony_confirmed || f.transcript_summary || '',
          scriptScore: f.script_adherence_score,
        };
      }),
    });
  } catch (err) {
    console.error('Campaign responses API error:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
