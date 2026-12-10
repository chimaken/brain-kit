import { BaseAdapter } from "./base.js";
import type { RawJob } from "../types.js";
import { stripHtml, type AdapterRunOptions } from "@schlessera/brain-scrape";

// SimplyHired uses Chakra UI with consistent class patterns
const BASE_URL = "https://www.simplyhired.com/search";

// Neutral default search terms — override via the module `queries` config to
// target the roles you actually care about.
const DEFAULT_QUERIES = ["software engineer", "backend engineer", "platform engineer"];

export class SimplyHiredAdapter extends BaseAdapter {
  readonly source = "simplyhired" as const;
  readonly name = "SimplyHired";
  readonly tier = 2 as const;
  /** Its job pages, which detail-page enrichment may follow (#36). */
  override readonly detailHosts = ["simplyhired.com"];
  /** Its job pages get the same spacing as its search pages (#36). */
  override readonly detailFetchOptions = { delayMs: 3000 };

  private readonly queries: string[];

  constructor(queries?: string[]) {
    super();
    this.queries = queries && queries.length > 0 ? queries : DEFAULT_QUERIES;
  }

  protected async scrapePages(opts: AdapterRunOptions) {
    const pages = this.ledger();
    const allJobs: RawJob[] = [];
    const seenIds = new Set<string>();

    for (const query of opts.queries?.length ? opts.queries : this.queries) {
      const url = `${BASE_URL}?q=${encodeURIComponent(query)}&l=remote&pn=1`;
      try {
        this.ctx.log(`[simplyhired] Searching: ${query}...`);

        const page = await this.http.getPage(
          url,
          this.fetchOptions(opts, {
            delayMs: 3000,
          }),
        );

        const jobs = this.parseListings(page.body);
        // No `declaredEmpty`: nothing in the captured markup identifies a
        // search that genuinely returned nothing, and a marker nobody has
        // captured is a guess. Until one is, a served page this parser reads
        // no jobs off is reported as drift — the 403s this board intermittently
        // answers with already throw, so they are not what this would catch.
        pages.read(url, jobs.length, { from: page.url });

        for (const job of jobs) {
          if (!seenIds.has(job.source_id)) {
            seenIds.add(job.source_id);
            allJobs.push(job);
          }
        }

        this.ctx.log(`[simplyhired] ${query}: ${jobs.length} jobs`);
      } catch (err) {
        pages.unreachable(url, err);
      }
    }

    this.ctx.log(`[simplyhired] Total: ${allJobs.length} unique jobs`);
    return this.makeResult(allJobs, pages);
  }

  private parseListings(html: string): RawJob[] {
    const jobs: RawJob[] = [];

    // Scan for job links and surrounding content
    const linkRegex = /<a[^>]*href="(\/job\/([^"?]+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;
    const seen = new Set<string>();

    // Collect all job links with their titles
    const jobLinks: Array<{ id: string; href: string; title: string; context: string }> = [];

    while ((match = linkRegex.exec(html)) !== null) {
      const [, href, id, titleHtml] = match;
      const title = stripHtml(titleHtml).trim();

      // Skip navigation/filter links, only want actual job titles
      if (!id || seen.has(id) || title.length < 5 || href.includes("clk")) continue;
      seen.add(id);

      // Grab surrounding context (1500 chars after the link) for metadata extraction
      const startIdx = match.index;
      const context = html.slice(startIdx, startIdx + 1500);

      jobLinks.push({ id, href, title, context });
    }

    for (const { id, href, title, context } of jobLinks) {
      // Extract company name (typically follows the title link)
      const companyMatch =
        context.match(/class="[^"]*company[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/<span[^>]*data-testid="[^"]*company[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/class="[^"]*employer[^"]*"[^>]*>([\s\S]*?)<\//);
      const company = companyMatch ? stripHtml(companyMatch[1]) : "Unknown";

      // Extract location
      const locationMatch =
        context.match(/class="[^"]*location[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/Remote[^<]*/i);
      const location = locationMatch ? stripHtml(locationMatch[0]) : "Remote";

      // Extract salary
      const salaryMatch = context.match(
        /\$[\d,]+(?:\.\d{2})?\s*(?:-|to|–)\s*\$[\d,]+(?:\.\d{2})?\s*(?:a year|per year|annually|\/yr)?/i,
      );
      let salaryRaw = salaryMatch ? salaryMatch[0] : undefined;
      let salaryMin: number | undefined;
      let salaryMax: number | undefined;

      if (salaryRaw) {
        const nums = salaryRaw.match(/[\d,]+/g);
        if (nums && nums.length >= 2) {
          salaryMin = parseInt(nums[0].replace(/,/g, ""));
          salaryMax = parseInt(nums[1].replace(/,/g, ""));
        }
      }

      // Extract job type
      const typeMatch = context.match(/(?:Full-time|Part-time|Contract|Temporary|Internship)/i);
      let jobType: RawJob["job_type"] = "full_time";
      if (typeMatch) {
        const t = typeMatch[0].toLowerCase();
        if (t.includes("contract") || t.includes("temporary")) jobType = "contract";
        else if (t.includes("part")) jobType = "part_time";
      }

      jobs.push({
        source: "simplyhired",
        source_id: id,
        title,
        company,
        url: `https://www.simplyhired.com${href}`,
        source_url: `https://www.simplyhired.com${href}`,
        location,
        remote_type: "fully_remote",
        job_type: jobType,
        salary_min: salaryMin,
        salary_max: salaryMax,
        salary_raw: salaryRaw,
        salary_currency: salaryRaw ? "USD" : undefined,
      });
    }

    return jobs;
  }
}
