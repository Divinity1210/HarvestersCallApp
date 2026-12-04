import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser, isAdminRole } from '@/lib/auth';

/**
 * GET /api/export/next-steps?campaignId=xxx
 * Export all confirmed next-step commitments as CSV.
 */
export async function GET(request) {
  try {
    const session = await getSessionUser();
    if (!session || !isAdminRole(session.role)) {
      return NextResponse.json({ error: 'Unauthorized. Admin access required.' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const campaignId = searchParams.get('campaignId') || null;

    const rows = await query(`
      SELECT 
        c.initiated_at,
        l.full_name as lead_name,
        l.phone_number,
        l.metadata as lead_metadata,
        u.full_name as agent_name,
        CASE 
          WHEN qa.next_steps_confirmed IS NOT NULL AND jsonb_typeof(qa.next_steps_confirmed) = 'array' AND jsonb_array_length(qa.next_steps_confirmed) > 0 
          THEN qa.next_steps_confirmed 
          WHEN qa.next_steps_extracted IS NOT NULL AND jsonb_typeof(qa.next_steps_extracted) = 'array'
          THEN qa.next_steps_extracted
          ELSE '[]'::jsonb
        END as next_steps_confirmed
      FROM qa_results qa
      JOIN calls c ON c.id = qa.call_id
      LEFT JOIN leads l ON l.id = c.lead_id
      LEFT JOIN users u ON u.id = c.agent_id
      WHERE (
        (qa.next_steps_confirmed IS NOT NULL AND jsonb_typeof(qa.next_steps_confirmed) = 'array' AND jsonb_array_length(qa.next_steps_confirmed) > 0)
        OR (qa.next_steps_extracted IS NOT NULL AND jsonb_typeof(qa.next_steps_extracted) = 'array' AND jsonb_array_length(qa.next_steps_extracted) > 0)
      )
        AND ($1::uuid IS NULL OR c.campaign_id = $1::uuid)
      ORDER BY qa.created_at DESC
    `, [campaignId]);

    const headers = ['Date', 'Attendee', 'Phone Number', 'Email', 'Zone', 'Next Step', 'Commitment', 'Volunteer Caller'];
    const csvRows = [];

    for (const r of rows) {
      const date = r.initiated_at ? new Date(r.initiated_at).toLocaleDateString() : '';
      const meta = r.lead_metadata || {};
      const zone = meta.zone || meta.Zone || meta.city || meta.City || '';
      const email = meta.email || meta.Email || meta.email_address || '';

      const steps = Array.isArray(r.next_steps_confirmed)
        ? r.next_steps_confirmed
        : (typeof r.next_steps_confirmed === 'string' ? JSON.parse(r.next_steps_confirmed || '[]') : []);

      for (const step of steps) {
        const rawStep = typeof step === 'string' ? step : step.step || step.name || JSON.stringify(step);
        let questionOrStep = rawStep;
        let commitmentValue = 'Yes';

        if (typeof rawStep === 'string' && rawStep.includes('→')) {
          const parts = rawStep.split('→');
          questionOrStep = parts[0].trim();
          commitmentValue = parts.slice(1).join('→').trim() || 'Yes';
        } else if (typeof rawStep === 'string' && rawStep.includes('->')) {
          const parts = rawStep.split('->');
          questionOrStep = parts[0].trim();
          commitmentValue = parts.slice(1).join('->').trim() || 'Yes';
        }

        csvRows.push([
          date,
          csvEscape(r.lead_name || 'Unknown'),
          csvEscape(r.phone_number || ''),
          csvEscape(email),
          csvEscape(zone),
          csvEscape(questionOrStep),
          csvEscape(commitmentValue),
          csvEscape(r.agent_name || 'Volunteer Caller'),
        ]);
      }
    }

    if (csvRows.length === 0) {
      return new NextResponse('No next-step commitments found.', {
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    const csv = [headers.join(','), ...csvRows.map(r => r.join(','))].join('\n');

    return new NextResponse(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="next_steps_${new Date().toISOString().split('T')[0]}.csv"`,
      },
    });
  } catch (err) {
    console.error('Export next-steps error:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

function csvEscape(str) {
  if (!str) return '';
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}
