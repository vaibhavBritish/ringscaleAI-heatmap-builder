import prisma from '../lib/prisma.js';

const directories = [
  { name: 'Hotfrog', submissionUrl: 'https://www.hotfrog.in', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 52, country: 'India' },
  { name: 'Justdial', submissionUrl: 'https://www.justdial.com/add-business', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 72, country: 'India' },
  { name: 'IndiaMART', submissionUrl: 'https://seller.indiamart.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 74, country: 'India' },
  { name: 'Sulekha', submissionUrl: 'https://www.sulekha.com/list-your-business', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 58, country: 'India' },
  { name: 'TradeIndia', submissionUrl: 'https://www.tradeindia.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 55, country: 'India' },
  { name: 'Yellowpages India', submissionUrl: 'https://www.yellowpages.co.in', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 48, country: 'India' },
  { name: 'IndiaBizClub', submissionUrl: 'https://www.indiabizclub.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 38, country: 'India' },
  { name: 'Exporters India', submissionUrl: 'https://www.exportersindia.com', hasApi: false, requiresManual: true, supportsBacklink: false, domainAuthority: 41, country: 'India' },
  { name: 'Cylex India', submissionUrl: 'https://www.cylex.in', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 45, country: 'India' },
  { name: 'Grotal', submissionUrl: 'https://www.grotal.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 36, country: 'India' },
  { name: 'Bizify', submissionUrl: 'https://www.bizify.in', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 30, country: 'India' },
  { name: 'Brownbook', submissionUrl: 'https://www.brownbook.net', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 47, country: 'global' },
  { name: 'Yelp', submissionUrl: 'https://biz.yelp.com/claim', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 93, country: 'global' },

  // USA
  { name: 'Better Business Bureau', submissionUrl: 'https://www.bbb.org/get-listed', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 92, country: 'USA' },
  { name: 'Yellow Pages (US)', submissionUrl: 'https://www.yellowpages.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 87, country: 'USA' },
  { name: 'Manta', submissionUrl: 'https://www.manta.com/claim', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 78, country: 'USA' },
  { name: 'Superpages', submissionUrl: 'https://www.superpages.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 73, country: 'USA' },
  { name: 'MapQuest', submissionUrl: 'https://www.mapquest.com', hasApi: false, requiresManual: true, supportsBacklink: false, domainAuthority: 90, country: 'USA' },
  { name: 'Angi', submissionUrl: 'https://www.angi.com/pros', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 86, country: 'USA' },
  { name: 'Citysearch', submissionUrl: 'https://www.citysearch.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 70, country: 'USA' },
  { name: 'Chamber of Commerce', submissionUrl: 'https://www.chamberofcommerce.com/add-business', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 72, country: 'USA' },
  { name: 'MerchantCircle', submissionUrl: 'https://www.merchantcircle.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 65, country: 'USA' },
  { name: 'EZlocal', submissionUrl: 'https://www.ezlocal.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 50, country: 'USA' },
  { name: 'Nextdoor', submissionUrl: 'https://business.nextdoor.com', hasApi: false, requiresManual: true, supportsBacklink: false, domainAuthority: 85, country: 'USA' },
  { name: 'Thumbtack', submissionUrl: 'https://www.thumbtack.com/pro', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 80, country: 'USA' },
  { name: 'Local.com', submissionUrl: 'https://www.local.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 62, country: 'USA' },

  // Canada
  { name: 'YellowPages.ca', submissionUrl: 'https://www.yellowpages.ca', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 75, country: 'Canada' },
  { name: '411.ca', submissionUrl: 'https://411.ca', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 62, country: 'Canada' },
  { name: 'Canpages', submissionUrl: 'https://www.canpages.ca', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 55, country: 'Canada' },
  { name: 'Cylex Canada', submissionUrl: 'https://www.cylex-canada.ca', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 45, country: 'Canada' },
  { name: 'Hotfrog Canada', submissionUrl: 'https://www.hotfrog.ca', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 48, country: 'Canada' },
  { name: 'BBB Canada', submissionUrl: 'https://www.bbb.org/ca/get-listed', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 92, country: 'Canada' },
  { name: 'Profile Canada', submissionUrl: 'https://www.profilecanada.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 46, country: 'Canada' },
  { name: 'iBegin Canada', submissionUrl: 'https://www.ibegin.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 44, country: 'Canada' },
  { name: 'Canadian Business Directory', submissionUrl: 'https://www.canadianbusinessdirectory.ca', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 35, country: 'Canada' },
  { name: 'HomeStars', submissionUrl: 'https://homestars.com/pros', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 60, country: 'Canada' },
  { name: 'n49', submissionUrl: 'https://www.n49.com', hasApi: false, requiresManual: true, supportsBacklink: true, domainAuthority: 50, country: 'Canada' },
];

async function main() {
  console.log('Seeding directories...');
  let created = 0;
  let updated = 0;

  // Clean up any directories that are no longer in our simple list
  const activeNames = directories.map(d => d.name);
  const deleteResult = await prisma.citationDirectory.deleteMany({
    where: { 
      name: { notIn: activeNames } 
    }
  });
  console.log(`Deleted ${deleteResult.count} standard/complex directories from DB.`);

  for (const dir of directories) {
    const existing = await prisma.citationDirectory.findFirst({
      where: { name: dir.name }
    });

    if (existing) {
      await prisma.citationDirectory.update({
        where: { id: existing.id },
        data: dir
      });
      updated++;
    } else {
      await prisma.citationDirectory.create({
        data: dir
      });
      created++;
    }
  }

  console.log(`Seeding complete. Created: ${created}, Updated: ${updated}. Total directories: ${directories.length}`);
}

main()
  .catch((e) => {
    console.error('Error seeding directories:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
