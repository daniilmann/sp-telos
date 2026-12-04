def required_scenarios:
  {
    "weekly-task-overview.spec.ts": [
      "shows the week and return date with the right certainty (confirmed)",
      "shows the week and return date with the right certainty (localEstimate)",
      "shows the week and return date with the right certainty (crossesWeekBoundary)",
      "advances the open overview at the cutoff (fresh first read)",
      "advances the open overview at the cutoff (stale first read)",
      "advances the open overview at the cutoff (error first read)"
    ],
    "goals.spec.ts": [
      "owner creates edits and closes the three records",
      "invalid Objective and KR cannot be saved",
      "owner revises the KR and sees one previous version",
      "owner revises a closed KR without changing its closure",
      "A committed draft survives a journal write failure"
    ],
    "save-confirmation.spec.ts": [
      "server acknowledgement is visible in the form and data arrives on a second client",
      "offline input survives closing the form and retry obtains a new acknowledgement",
      "concurrent writes leave one intact value and history",
      "The version changes between status and value reads",
      "Import revokes confirmation for identical data",
      "A newer draft intent arrives during deletion",
      "A newer draft intent arrives during deletion (the deletion aborts)"
    ],
    "initiative-task-links.spec.ts": [
      "Mark a project and reopen the same initiative",
      "Move a task or change its initiative without rewriting direct KR",
      "Resolve renamed base objects by their original IDs"
    ],
    "initiative-task-sync.spec.ts": [
      "Resolve either delivery order and return of the original ID",
      "Converge concurrent changes by whole key",
      "Confirm on the writer and read independently on a second client"
    ],
    "initiative-task-backup.spec.ts": [
      "Import a full synthetic backup in an isolated profile"
    ],
    "kr-values.spec.ts": [
      "Record measurements and read them on two devices",
      "Keep a visible measurement unconfirmed when its receipt is unavailable"
    ],
    "quarter-review.spec.ts": [
      "Show recorded facts at quarter close",
      "Refresh quarter facts on two devices"
    ],
    "journal-entries.spec.ts": [
      "Create a journal entry and read it on a second client",
      "Keep a journal reference through archive and backup import",
      "Recover journal input without assistant access"
    ]
  }
  | to_entries | map(.key as $file | .value[] | [$file, [.]]) | sort;

def scenarios($parents):
  (.specs[]? | {key: [.file, ($parents + [.title])], ok, tests}),
  (.suites[]? | scenarios($parents + [.title]));

def passed_once:
  .ok == true and (.tests | type == "array" and length == 1)
  and (.tests[0] |
    .expectedStatus == "passed" and .status == "expected"
    and (.results | type == "array" and length == 1)
    and (.results[0] | .status == "passed" and ((has("retry") | not) or .retry == 0)));

if env.BROWSER_REPORT_MODE == "manifest" and . == null then required_scenarios
else length == 1 and (
  [.[0].suites[] | scenarios([])] as $scenarios
  | ($scenarios | map(.key) | sort) == required_scenarios
    and all($scenarios[]; passed_once))
end
