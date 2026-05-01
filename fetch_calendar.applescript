-- Fetches events from the Home calendar for the next 7 days.
-- Output per event: calendarName|||eventTitle|||YYYY-MM-DD|||startSeconds|||endSeconds###
-- startSeconds / endSeconds = seconds since midnight (locale-independent)

tell application "Calendar"
    set output to ""
    set todayDate to current date
    set todayDate's time to 0
    set endDate to todayDate + (8 * days)

    repeat with cal in calendars
        if name of cal is "Home" then
            set theEvents to (every event of cal whose start date >= todayDate and start date < endDate)
            repeat with ev in theEvents
                set evTitle to summary of ev
                set evStart to start date of ev
                set evEnd to end date of ev

                set yr to year of evStart as integer
                set mo to month of evStart as integer
                set dy to day of evStart as integer
                set dateStr to yr & "-" & text -2 thru -1 of ("0" & mo) & "-" & text -2 thru -1 of ("0" & dy)

                set startSecs to time of evStart
                set endSecs to time of evEnd

                set output to output & (name of cal) & "|||" & evTitle & "|||" & dateStr & "|||" & startSecs & "|||" & endSecs & "###"
            end repeat
        end if
    end repeat

    return output
end tell
