import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getRegionDirectoryWhere } from '@/lib/citation-region';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    // Indian visitors see Indian directories; everyone else sees USA + Canada.
    // Missing isActive is treated as active (common after manual Mongo edits omit the field).
    const directories = await prisma.citationDirectory.findMany({
      where: await getRegionDirectoryWhere(),
      orderBy: [
        { domainAuthority: 'desc' },
        { name: 'asc' },
      ],
    });
    return NextResponse.json({ data: directories });
  } catch (error) {
    console.error('[citation-directories] GET error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
